/**
 * photoSyncService.js - ROBUSTE
 * 
 * ⭐ Gère:
 * - Coupure en plein cours (flag isSyncing)
 * - Checksum change (compare avec DB)
 * - Récupération photos pending au démarrage
 * - DB corrompue (backup + recréer)
 * - Timeout API
 */

import * as db from './db.js';
import { resolveUniverseCode } from './universeAliases.js';
import * as downloadService from './photoDownloadService.js';
import { triggerParticipantSync } from './photosystem.js';
import logger from '../../../services/LoggerService.js';
import path from 'path';
import os from 'os';
import * as fs from 'fs/promises';

const CONFIG = {
  SYNC_INTERVAL_MS: 30000,
  SYNC_TIMEOUT_MS: 10000,
  // Le serveur répond par lots (50 photos). Tant qu'un lot contient des photos, le suivant est
  // demandé aussitôt au lieu d'attendre le prochain cycle de 30 s.
  FOLLOW_UP_DELAY_MS: 1000,
  MAX_FOLLOW_UPS: 40,
  // Au démarrage, on ne remonte jamais plus loin que ce nombre de jours
  MAX_CATCHUP_DAYS: 7,
};

let API_BASE_URL = process.env.PHOTO_API_URL;
if (!API_BASE_URL) {
  console.warn('[PhotoSync] ⚠️  PHOTO_API_URL non définie');
  API_BASE_URL = 'http://localhost:8888/printStationServer/api/checkPhotos.php';
}
console.log('[PhotoSync] API URL:', API_BASE_URL);

function getMediasDir() {
  const platform = process.platform;
  if (platform === 'win32') {
    return path.join('C:', 'PrintStationApp', 'Medias');
  } else if (platform === 'darwin') {
    return path.join(os.homedir(), 'Documents', 'PrintStationApp', 'Medias');
  } else {
    return path.join(os.homedir(), '.PrintStationApp', 'Medias');
  }
}

function getParticipantDir(participantId) {
  return path.join(getMediasDir(), participantId);
}

const MEDIAS_DIR = getMediasDir();
console.log('[PhotoSync] Plateforme:', process.platform);
console.log('[PhotoSync] Dossier médias:', MEDIAS_DIR);

let syncInterval = null;
let lastGlobalSync = null;
let lastGlobalId = 0;
let isSyncing = false;
let serviceRunning = false;
let followUpCount = 0;
let followUpTimer = null;
let syncStats = {
  totalRuns: 0,
  successfulRuns: 0,
  failedRuns: 0,
  photosDiscovered: 0,
  photosUpdated: 0,
};

/**
 * Démarrer le service
 */
export async function startSyncService() {
  // main.js peut demander le démarrage deux fois (lancement, puis enregistrement de la config)
  if (serviceRunning) {
    return;
  }
  serviceRunning = true;

  console.log('[PhotoSync] Service démarrage...');
  logger.info('PHOTO_SYNC', 'Service de synchronisation démarré');

  try {
    // ⭐ Vérifier/réparer la DB au démarrage
    await verifyDatabase();
  } catch (error) {
    console.error('[PhotoSync] Erreur vérification DB:', error.message);
  }

  // ⭐ Restaurer le curseur de pagination depuis la DB
  try {
    const syncState = await db.getSyncState();
    if (syncState) {
      const start = pickStartupCursor(syncState);
      lastGlobalSync = start.lastSync;
      lastGlobalId = start.lastId;
      console.log(`[PhotoSync] 🔄 Curseur restauré (${start.mode}): lastSync=${lastGlobalSync}, lastId=${lastGlobalId}`);
      logger.info('PHOTO_SYNC', 'Curseur de pagination restauré', {
        lastSync: lastGlobalSync,
        lastId: lastGlobalId,
        mode: start.mode,
        savedLastSync: syncState.last_sync,
        savedLastId: syncState.last_id
      });
    }
  } catch (error) {
    console.error('[PhotoSync] Erreur restauration curseur:', error.message);
  }

  try {
    await resumePendingDownloads();
  } catch (error) {
    console.error('[PhotoSync] Erreur resume pending:', error.message);
  }

  await performSync();

  if (!serviceRunning) {
    return; // arrêté pendant le démarrage
  }

  syncInterval = setInterval(performSync, CONFIG.SYNC_INTERVAL_MS);
  console.log(`[PhotoSync] Service actif (interval: ${CONFIG.SYNC_INTERVAL_MS}ms)`);
}

/**
 * Choisir d'où repartir au démarrage.
 *
 * Sans curseur, le serveur ne liste que les photos créées depuis minuit. Une photo créée la
 * veille après le dernier passage de la borne n'était donc jamais découverte. On repart du
 * curseur enregistré s'il date d'avant aujourd'hui, et de minuit sinon : relister la journée
 * à chaque démarrage rattrape une photo que le curseur aurait dépassée (les photos déjà
 * connues sont ignorées).
 */
export function pickStartupCursor(syncState, nowMs = Date.now()) {
  const savedSync = Number(syncState?.last_sync);
  if (!Number.isFinite(savedSync) || savedSync <= 0) {
    return { lastSync: null, lastId: 0, mode: 'aucun curseur enregistré' };
  }

  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  const midnightSec = Math.floor(midnight.getTime() / 1000);
  const oldestSec = Math.floor(nowMs / 1000) - CONFIG.MAX_CATCHUP_DAYS * 86400;

  if (savedSync >= midnightSec) {
    return { lastSync: midnightSec, lastId: 0, mode: 'reprise depuis minuit' };
  }
  if (savedSync < oldestSec) {
    return { lastSync: oldestSec, lastId: 0, mode: `reprise limitée à ${CONFIG.MAX_CATCHUP_DAYS} jours` };
  }
  return { lastSync: savedSync, lastId: Number(syncState.last_id) || 0, mode: 'reprise depuis le curseur enregistré' };
}

/**
 * ⭐ Vérifier l'intégrité de la DB
 */
async function verifyDatabase() {
  try {
    console.log('[PhotoSync] 🔍 Vérification DB...');
    
    // Essayer une requête simple
    const result = await db.getPhotosByStatus('complete', 1);
    console.log('[PhotoSync] ✅ DB intègre');
    
  } catch (error) {
    console.error('[PhotoSync] ⚠️  DB CORROMPUE:', error.message);
    
    // ⭐ Backup et recréer
    try {
      const dbPath = path.join(MEDIAS_DIR, 'data.db');
      const backupPath = path.join(MEDIAS_DIR, `data.db.backup.${Date.now()}`);
      
      await fs.rename(dbPath, backupPath);
      console.log(`[PhotoSync] ✅ Backup sauvegardé: ${backupPath}`);
      
      // Recréer la DB
      await db.initDB();
      console.log('[PhotoSync] ✅ DB recréée');
      
    } catch (backupError) {
      console.error('[PhotoSync] ❌ Impossible de recréer la DB:', backupError.message);
      throw backupError;
    }
  }
}

/**
 * Reprendre les téléchargements pending
 */
async function resumePendingDownloads() {
  try {
    console.log('[PhotoSync] 🔄 Recherche photos pending...');
    
    const pendingPhotos = await db.getPhotosByStatus('pending', 10000);
    
    console.log(`[PhotoSync] 🔄 ${pendingPhotos.length} photos pending trouvées`);
    
    for (const photo of pendingPhotos) {
      console.log(`[PhotoSync] 📥 Relance: ${photo.id}`);
      try {
        await downloadService.enqueueDownload(photo.id);
      } catch (error) {
        console.error(`[PhotoSync] ⚠️  Erreur enqueue ${photo.id}:`, error.message);
      }
    }
    
    if (pendingPhotos.length > 0) {
      console.log(`[PhotoSync] ✅ ${pendingPhotos.length} téléchargements relancés`);
    }
    
  } catch (error) {
    console.error('[PhotoSync] ❌ Erreur resumePendingDownloads:', error.message);
  }
}

export function stopSyncService() {
  serviceRunning = false;
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }
  if (followUpTimer) {
    clearTimeout(followUpTimer);
    followUpTimer = null;
  }
  console.log('[PhotoSync] Service arrêté');
}

/**
 * Cycle de sync avec timeout
 */
async function performSync() {
  if (isSyncing) {
    console.log('[PhotoSync] ⏭️  Sync déjà en cours');
    return;
  }

  isSyncing = true;
  syncStats.totalRuns++;
  
  console.log(`[PhotoSync] 🔄 Cycle ${syncStats.totalRuns}`);

  try {
    // ⭐ Wrap dans un timeout global
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Sync timeout')), 30000)
    );

    const syncPromise = performSyncInternal();

    const outcome = await Promise.race([syncPromise, timeoutPromise]);

    // Le lot contenait des photos : il en reste peut-être. Demander la suite tout de suite,
    // sinon la borne ne découvre qu'un lot toutes les 30 s.
    if (outcome?.received > 0 && outcome.cursorAdvanced && followUpCount < CONFIG.MAX_FOLLOW_UPS) {
      followUpCount++;
      if (serviceRunning && !followUpTimer) {
        followUpTimer = setTimeout(() => {
          followUpTimer = null;
          performSync();
        }, CONFIG.FOLLOW_UP_DELAY_MS);
      }
    } else {
      followUpCount = 0;
    }

  } catch (error) {
    followUpCount = 0;
    console.error('[PhotoSync] ❌ Erreur sync:', error.message);
    logger.error('PHOTO_SYNC', `Erreur cycle sync #${syncStats.totalRuns}`, {
      error: error.message,
      lastSync: lastGlobalSync,
      cycle: syncStats.totalRuns
    });
    syncStats.failedRuns++;
  } finally {
    isSyncing = false;
  }
}

async function performSyncInternal() {
  const previousSync = lastGlobalSync;
  const previousId = lastGlobalId;
  console.log('[PhotoSync] 📡 Appel API...');
  const response = await fetchAllPhotosFromAPI(lastGlobalSync, lastGlobalId);

  if (!response || !response.photos) {
    console.warn('[PhotoSync] ⚠️  Réponse API invalide');
    logger.warn('PHOTO_SYNC', 'Réponse API invalide ou vide', {
      lastSync: lastGlobalSync,
      responseKeys: response ? Object.keys(response) : 'null'
    });
    syncStats.failedRuns++;
    return { received: 0, cursorAdvanced: false };
  }

  console.log(`[PhotoSync] 📥 Reçu: ${response.photos.length} photos`);

  // Logger les détails de chaque photo reçue
  if (response.photos.length > 0) {
    logger.info('PHOTO_SYNC', `API retourne ${response.photos.length} photos`, {
      lastSyncEnvoyé: previousSync,
      lastIdEnvoyé: lastGlobalId,
      lastSyncReçu: response.lastSync,
      lastIdReçu: response.lastId,
      photoIds: response.photos.map(p => p.id),
      participants: [...new Set(response.photos.map(p => p.participantId))],
    });
  } else {
    logger.debug('PHOTO_SYNC', 'API retourne 0 photos', {
      lastSync: lastGlobalSync,
      lastId: lastGlobalId,
      cycle: syncStats.totalRuns
    });
  }

  if (response.lastSync) {
    lastGlobalSync = response.lastSync;
  }
  if (response.lastId) {
    lastGlobalId = response.lastId;
  }

  let totalAdded = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;

  for (const remotePhoto of response.photos) {
    const result = await processRemotePhoto(remotePhoto);
    if (result.added) totalAdded++;
    if (result.updated) totalUpdated++;
    if (result.skipped) totalSkipped++;
    if (result.error) totalErrors++;
  }

  // ⭐ Persister le curseur en DB pour survivre aux redémarrages. Après le traitement du lot,
  // et seulement s'il est passé sans erreur : un lot interrompu ou en erreur sera redemandé
  // au prochain démarrage au lieu d'être sauté.
  if ((response.lastSync || response.lastId) && totalErrors === 0) {
    try {
      await db.saveSyncState(lastGlobalSync, lastGlobalId);
    } catch (error) {
      console.error('[PhotoSync] Erreur sauvegarde curseur:', error.message);
      logger.error('PHOTO_SYNC', 'Erreur sauvegarde curseur', { error: error.message });
    }
  }

  syncStats.photosDiscovered += totalAdded;
  syncStats.photosUpdated += totalUpdated;
  syncStats.successfulRuns++;

  if (totalAdded > 0 || totalUpdated > 0) {
    console.log(`[PhotoSync] ✅ ${totalAdded} ajoutées, ${totalUpdated} mises à jour, ${totalSkipped} skip`);
    logger.info('PHOTO_SYNC', `Sync terminé: ${totalAdded} ajoutées, ${totalUpdated} MAJ, ${totalSkipped} skip, ${totalErrors} erreurs`, {
      added: totalAdded,
      updated: totalUpdated,
      skipped: totalSkipped,
      errors: totalErrors,
      lastSync: lastGlobalSync
    });
  } else {
    console.log(`[PhotoSync] ✅ Aucune nouvelle`);
  }

  return {
    received: response.photos.length,
    cursorAdvanced: lastGlobalSync !== previousSync || lastGlobalId !== previousId
  };
}

async function fetchAllPhotosFromAPI(lastSync, lastId = 0) {
  let apiUrl = API_BASE_URL;
  if (!apiUrl.includes('.php')) {
    // apiUrl = `${apiUrl}/checkPhotos.php`;
    apiUrl = `${apiUrl}/checkPhotos`;
  }

  const url = new URL(apiUrl);
  if (lastSync) {
    url.searchParams.append('lastSync', lastSync);
  }
  if (lastId > 0) {
    url.searchParams.append('lastId', lastId);
  }

  // Ajouter le pos_id (sales_point_id) depuis la config machine
  try {
    const machineConfig = await db.getMachineConfig();
    if (machineConfig && machineConfig.sales_point_id) {
      url.searchParams.append('pos_id', machineConfig.sales_point_id);
      console.log('[PhotoSync] pos_id ajouté:', machineConfig.sales_point_id);
    } else {
      console.warn('[PhotoSync] ⚠️ sales_point_id non configuré');
    }
  } catch (error) {
    console.error('[PhotoSync] Erreur récupération config:', error.message);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CONFIG.SYNC_TIMEOUT_MS);

  try {
    console.log(`[PhotoSync] 📡 ${url.toString()}`);
    
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'PrintStation/1.0',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      logger.error('PHOTO_SYNC', `API HTTP ${response.status}`, { url: url.toString(), status: response.status });
      throw new Error(`HTTP ${response.status}`);
    }

    const jsonResponse = await response.json();

    logger.debug('PHOTO_SYNC', `API réponse reçue`, {
      url: url.toString(),
      photosCount: jsonResponse?.photos?.length || 0,
      lastSync: jsonResponse?.lastSync,
      success: jsonResponse?.success
    });

    return jsonResponse;

  } catch (error) {
    console.error('[PhotoSync] ✗ Erreur API:', error.message);
    logger.error('PHOTO_SYNC', `Erreur appel API`, {
      url: url.toString(),
      error: error.message,
      lastSync
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Traiter une photo de l'API
 * ⭐ Détecte les changements de checksum
 */
async function processRemotePhoto(remotePhoto) {
  const result = { added: false, updated: false, skipped: false, error: false };

  try {
    let existing = null;
    try {
      existing = await db.getPhoto(remotePhoto.id);
    } catch (error) {
      console.warn(`[PhotoSync] ⚠️  Erreur check DB: ${error.message}`);
    }

    if (existing) {
      // La photo existe
      if (existing.status === 'complete') {
        // ⭐ IMPORTANT: Vérifier si le checksum a changé
        if (existing.checksum !== remotePhoto.checksum) {
          console.log(`[PhotoSync] 🔄 ${remotePhoto.id}: checksum changé, re-téléchargement`);

          // Forcer le re-téléchargement, en attendant le NOUVEAU checksum : avec l'ancien, le
          // fichier retéléchargé échouait à la vérification à chaque tentative.
          await db.updatePhotoChecksum(remotePhoto.id, remotePhoto.checksum);
          await db.updatePhotoStatus(remotePhoto.id, 'pending');
          await downloadService.enqueueDownload(remotePhoto.id);

          result.updated = true;
          return result;
        }

        // Checksum identique, skip
        return result;
      }

      // En attente ou erreur. Si le serveur annonce maintenant un autre checksum (calculé la
      // première fois sur un fichier absent ou encore en cours d'écriture), on le reprend :
      // sinon la photo échoue à la vérification à chaque tentative, sans fin.
      if (
        remotePhoto.checksum &&
        existing.checksum !== remotePhoto.checksum &&
        existing.status !== 'purged' &&
        existing.purged !== 1
      ) {
        await db.updatePhotoChecksum(remotePhoto.id, remotePhoto.checksum);
        logger.warn('PHOTO_SYNC', `Checksum corrigé par le serveur pour la photo ${remotePhoto.id}`, {
          photoId: remotePhoto.id,
          status: existing.status,
          previous: existing.checksum,
          current: remotePhoto.checksum
        });
        result.updated = true;
        return result;
      }

      result.skipped = true;
      return result;
    }

    // ⭐ CORRECTION: Créer/mettre à jour le participant AVANT d'ajouter la photo
    const participantId = remotePhoto.participantId || 'unknown';
    // Même rattachement que pour les scans : une photo taguée avec une lettre rattachée
    // (ex. I) rejoint son univers réel au lieu d'en recréer un. La lettre d'origine est
    // conservée à part, pour qu'on sache en local d'où la photo est arrivée.
    const sourceUniverseId = remotePhoto.universe || null;
    const universeId = resolveUniverseCode(remotePhoto.universe) || 'unknown';

    try {
      // Ajouter/mettre à jour le participant localement
      await db.addOrUpdateParticipant(participantId, universeId, 'syncing');
      console.log(`[PhotoSync] ✅ Participant ${participantId} créé/mis à jour localement`);

      // Sync participant vers Supabase via callback (non bloquant)
      triggerParticipantSync(participantId, universeId, sourceUniverseId);
    } catch (error) {
      console.error(`[PhotoSync] ⚠️  Erreur création participant: ${error.message}`);
      // Continuer quand même pour ajouter la photo
    }

    // Nouvelle photo
    const photo = {
      id: remotePhoto.id,
      participantId: participantId,
      universe: universeId,
      sourceUniverse: sourceUniverseId,
      fileName: `${remotePhoto.id}.jpg`,
      url: remotePhoto.url,
      checksum: remotePhoto.checksum,
      size: remotePhoto.size,
      incrustationId: remotePhoto.incrustationId || remotePhoto.incrustation_id || null,
      datePhoto: remotePhoto.datePhoto || remotePhoto.date_photo || null,
      borneInfo: remotePhoto.borneInfo || remotePhoto.borne_info || null,
    };

    console.log(`[PhotoSync] ➕ ${remotePhoto.id}`);
    logger.info('PHOTO_SYNC', `Nouvelle photo découverte: ${remotePhoto.id}`, {
      photoId: remotePhoto.id,
      participantId,
      universeId,
      url: remotePhoto.url
    });

    try {
      await db.addPhoto(photo);
    } catch (error) {
      console.error(`[PhotoSync] ❌ Erreur DB: ${error.message}`);
      logger.error('PHOTO_SYNC', `Erreur insertion DB photo ${remotePhoto.id}`, {
        photoId: remotePhoto.id,
        error: error.message
      });
      result.error = true;
      return result;
    }

    result.added = true;

    await ensureParticipantDirectory(remotePhoto.participantId);

    console.log(`[PhotoSync] 📥 Enqueue: ${remotePhoto.id}`);
    try {
      await downloadService.enqueueDownload(remotePhoto.id);
    } catch (error) {
      console.error(`[PhotoSync] ⚠️  Erreur enqueue: ${error.message}`);
      logger.error('PHOTO_SYNC', `Erreur enqueue photo ${remotePhoto.id}`, {
        photoId: remotePhoto.id,
        error: error.message
      });
    }

  } catch (error) {
    console.error(`[PhotoSync] ✗ Erreur ${remotePhoto.id}: ${error.message}`);
    result.error = true;
  }

  return result;
}

async function ensureParticipantDirectory(participantId) {
  try {
    const participantDir = getParticipantDir(participantId);
    await fs.mkdir(participantDir, { recursive: true });
  } catch (error) {
    console.error(`[PhotoSync] ⚠️  Erreur mkdir: ${error.message}`);
  }
}

export function getServiceStats() {
  return {
    ...syncStats,
    lastGlobalSync,
    lastGlobalId,
    uptime: process.uptime(),
  };
}

export function resetStats() {
  syncStats = {
    totalRuns: 0,
    successfulRuns: 0,
    failedRuns: 0,
    photosDiscovered: 0,
    photosUpdated: 0,
  };
}