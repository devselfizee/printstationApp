/**
 * photoDownloadService.js - STRATÉGIE DE RETRY EN 4 PHASES
 *
 * ⭐ Principes:
 * - Jamais d'abandon silencieux
 * - Retry persistant avec next_retry_at
 * - 4 phases de retry avec timing croissant
 * - Forçage manuel possible
 */

import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import crypto from 'crypto';
import path from 'path';
import os from 'os';
import * as db from './db.js';
import logger from '../../../services/LoggerService.js';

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
const PARTIAL_EXT = '.partial';

/**
 * ============================================
 * CONFIGURATION RETRY EN 4 PHASES
 * ============================================
 *
 * Phase 1: 3 tentatives, toutes les 15 secondes
 * Phase 2: 3 tentatives, toutes les 2 minutes
 * Phase 3: 10 tentatives, toutes les 5 minutes
 * Phase 4: Illimité, toutes les 30 minutes (JAMAIS D'ABANDON)
 */
const RETRY_PHASES = {
  1: { maxAttempts: 3, delaySeconds: 15, name: 'Retry immédiat' },
  2: { maxAttempts: 3, delaySeconds: 120, name: 'Retry intermédiaire' },
  3: { maxAttempts: 10, delaySeconds: 300, name: 'Retry long' },
  4: { maxAttempts: Infinity, delaySeconds: 1800, name: 'Veille longue' },
};

const CONFIG = {
  MAX_CONCURRENT_DOWNLOADS: 2, // Réduit pour éviter saturation serveur
  DOWNLOAD_TIMEOUT_MS: 60000,
  MAX_CORRUPTION_COUNT: 3,
  MAX_QUEUE_SIZE: 500,
  RETRY_CHECK_INTERVAL_MS: 10000, // Vérifier les retry toutes les 10s
  QUEUE_PROCESS_INTERVAL_MS: 5000,
  RANDOM_DELAY_MAX_MS: 3000, // Délai aléatoire pour éviter les pics
  // Filet de sécurité : un téléchargement encore « en cours » après ce délai est annulé de
  // force et replanifié, quelle que soit l'étape où il est resté bloqué.
  STUCK_DOWNLOAD_MS: 150000,
  SUPERVISION_INTERVAL_MS: 15000,
  RECONCILE_INTERVAL_MS: 60000, // Rattrapage des photos en attente en base mais absentes de la file
  QUEUE_LOG_BUSY_INTERVAL_MS: 60000, // Journal de l'état de la file quand elle travaille
  QUEUE_LOG_IDLE_INTERVAL_MS: 600000, // ... et quand elle est vide (preuve de vie)
  STREAM_CLOSE_TIMEOUT_MS: 5000,
};

// Priorité des photos d'un participant qui vient de scanner : elles passent devant tout le reste
const SCAN_PRIORITY = 1000;

// Statuts d'une photo qui n'est pas encore sur le disque
const AWAITING_STATUSES = ['pending', 'downloading'];
const FAILED_STATUSES = ['failed_temp', 'failed_long_retry', 'error'];

console.log('[PhotoDownload] Plateforme:', process.platform);
console.log('[PhotoDownload] Dossier médias:', MEDIAS_DIR);

let downloadQueue = [];
// Téléchargements en cours : photoId → { photoId, url, participantId, startedAt, step, controller, abandoned }.
// La taille de cette table EST le nombre d'emplacements occupés : un emplacement ne peut donc
// plus rester pris par un téléchargement que plus personne ne suit.
const activeTasks = new Map();
let serviceStarted = false;
let queueInterval = null;
let retryInterval = null;
let supervisionInterval = null;
let isSupervising = false;
let lastReconcileAt = 0;
let lastQueueLogAt = 0;
let lastSuccessAt = null;
let downloadStats = {
  totalAttempts: 0,
  successfulDownloads: 0,
  failedDownloads: 0,
  corruptedDownloads: 0,
  bytesDownloaded: 0,
  lastUpdate: new Date(),
};

// Callback prévenant l'écran quand le disque est plein (injecté par main.js via photosystem)
let onDiskFullCallback = null;

export function setDiskFullCallback(callback) {
  onDiskFullCallback = callback;
}

// Allègement de la copie locale (injecté par main.js : il repose sur nativeImage d'Electron).
// Signature : async (cheminSource, cheminDestination) => infos. Absent : l'original est gardé.
let imageOptimizer = null;

export function setImageOptimizer(optimizer) {
  imageOptimizer = typeof optimizer === 'function' ? optimizer : null;
}

function notifyDiskFull(availableMB = null) {
  if (!onDiskFullCallback) return;
  try {
    onDiskFullCallback({ availableMB });
  } catch (error) {
    console.error('[PhotoDownload] Erreur notification disque plein:', error.message);
  }
}

/**
 * ============================================
 * DÉMARRAGE / ARRÊT DU SERVICE
 * ============================================
 */
export async function startDownloadService() {
  // main.js peut demander le démarrage deux fois (au lancement, puis après l'enregistrement
  // de la configuration) : un seul jeu d'intervalles doit tourner.
  if (serviceStarted) {
    return;
  }
  serviceStarted = true;

  console.log('[PhotoDownload] 🚀 Service démarrage...');

  await ensureDirectories();
  await recoverPartialDownloads();
  await resumeDownloads();

  if (!serviceStarted) {
    return; // arrêté pendant le démarrage
  }

  // Intervalle pour traiter la queue
  queueInterval = setInterval(processQueue, CONFIG.QUEUE_PROCESS_INTERVAL_MS);

  // Intervalle pour vérifier les photos prêtes à retry
  retryInterval = setInterval(checkRetrySchedule, CONFIG.RETRY_CHECK_INTERVAL_MS);

  // Surveillance : téléchargements bloqués, photos oubliées, journal de l'état de la file
  lastReconcileAt = Date.now();
  supervisionInterval = setInterval(superviseDownloads, CONFIG.SUPERVISION_INTERVAL_MS);

  console.log('[PhotoDownload] ✅ Service actif avec stratégie 4 phases');
  logger.info('PHOTO_DL', 'Service démarré', {
    phases: Object.keys(RETRY_PHASES).map(p => RETRY_PHASES[p].name),
    slots: CONFIG.MAX_CONCURRENT_DOWNLOADS,
    downloadTimeoutSec: CONFIG.DOWNLOAD_TIMEOUT_MS / 1000,
    stuckAfterSec: CONFIG.STUCK_DOWNLOAD_MS / 1000
  });
}

export function stopDownloadService() {
  serviceStarted = false;

  if (queueInterval) {
    clearInterval(queueInterval);
    queueInterval = null;
  }
  if (retryInterval) {
    clearInterval(retryInterval);
    retryInterval = null;
  }
  if (supervisionInterval) {
    clearInterval(supervisionInterval);
    supervisionInterval = null;
  }

  // Interrompre les téléchargements en cours pour refermer leurs fichiers. Ils n'écrivent plus
  // rien en base (elle se ferme juste après) : restés « downloading », ils sont repris au
  // prochain démarrage.
  for (const task of activeTasks.values()) {
    task.abandoned = true;
    task.controller.abort();
  }
  activeTasks.clear();
  downloadQueue = [];

  console.log('[PhotoDownload] 🛑 Service arrêté');
}

/**
 * ============================================
 * GESTION DES RETRY PLANIFIÉS
 * ============================================
 */
async function checkRetrySchedule() {
  try {
    const photosToRetry = await db.getPhotosReadyForRetry(50);

    if (photosToRetry.length === 0) return;

    console.log(`[PhotoDownload] ⏰ ${photosToRetry.length} photos prêtes pour retry`);

    // Log pour tracer dans les fichiers de logs
    logger.info('PHOTO_DL', `${photosToRetry.length} photos prêtes pour retry automatique`, {
      count: photosToRetry.length,
      photoIds: photosToRetry.map(p => p.id).slice(0, 10), // Max 10 IDs pour éviter des logs trop longs
      timestamp: new Date().toISOString()
    });

    for (const photo of photosToRetry) {
      // Délai aléatoire pour éviter les pics
      const randomDelay = Math.floor(Math.random() * CONFIG.RANDOM_DELAY_MAX_MS);

      setTimeout(async () => {
        if (!serviceStarted) return;

        try {
          const wasStuck = !photo.next_retry_at;

          // Si la photo n'avait pas de next_retry_at (photo bloquée), initialiser les infos de retry
          if (wasStuck) {
            console.log(`[PhotoDownload] 🔧 Initialisation retry pour photo bloquée: ${photo.id}`);
            logger.warn('PHOTO_DL', `Photo bloquée récupérée: ${photo.id}`, {
              photoId: photo.id,
              previousStatus: photo.status,
              previousError: photo.last_error_code
            });
            await db.updatePhotoRetryInfo(photo.id, {
              retryCount: photo.retry_count || 0,
              retryPhase: 1,
              nextRetryAt: Math.floor(Date.now() / 1000),
              lastErrorCode: photo.last_error_code || 'RECOVERED',
              lastErrorMessage: photo.last_error || 'Photo récupérée automatiquement',
              status: 'pending'
            });
          } else {
            await db.updatePhotoStatus(photo.id, 'pending');
          }

          await enqueueDownload(photo.id);

          logger.info('PHOTO_DL', `Retry automatique déclenché: ${photo.id}`, {
            photoId: photo.id,
            phase: photo.retry_phase || 1,
            attemptCount: photo.retry_count || 0,
            wasStuck,
            previousError: photo.last_error_code
          });
        } catch (error) {
          // La photo reste en base dans un statut que la surveillance ou le prochain
          // passage reprendra : on trace, sans laisser l'erreur remonter hors du timer.
          logger.error('PHOTO_DL', `Erreur déclenchement retry: ${photo.id}`, {
            photoId: photo.id,
            error: error.message
          });
        }
      }, randomDelay);
    }
  } catch (error) {
    console.error('[PhotoDownload] Erreur check retry schedule:', error.message);
    logger.error('PHOTO_DL', 'Erreur vérification retry schedule', { error: error.message });
  }
}

/**
 * Reprendre les téléchargements au démarrage
 */
async function resumeDownloads() {
  try {
    console.log('[PhotoDownload] 🔄 Recherche téléchargements à reprendre...');

    // Photos restées « downloading » : leur téléchargement était en cours quand l'appli s'est
    // fermée. Sans cette reprise elles ne sont plus jamais retentées.
    const interruptedPhotos = await db.getPhotosByStatus('downloading', 500);

    // Photos en pending (jamais commencées ou en attente)
    const pendingPhotos = await db.getPhotosByStatus('pending', 500);

    // Photos en failed_temp et failed_long_retry avec next_retry_at passé
    const failedPhotos = await db.getPhotosReadyForRetry(500);

    let resumedCount = 0;

    // Relancer les interrompues
    for (const p of interruptedPhotos) {
      await db.updatePhotoStatus(p.id, 'pending');
      await enqueueDownload(p.id);
      resumedCount++;
    }

    // Relancer les pending
    for (const p of pendingPhotos) {
      await enqueueDownload(p.id);
      resumedCount++;
    }

    // Relancer les failed prêts
    for (const p of failedPhotos) {
      await db.updatePhotoStatus(p.id, 'pending');
      await enqueueDownload(p.id);
      resumedCount++;
    }

    console.log(`[PhotoDownload] ✅ ${resumedCount} photos relancées`);
    logger.info('PHOTO_DL', 'Reprise téléchargements au démarrage', {
      pending: pendingPhotos.length,
      interrupted: interruptedPhotos.length,
      failedReady: failedPhotos.length,
      total: resumedCount
    });

  } catch (error) {
    console.error('[PhotoDownload] Erreur resume:', error.message);
    logger.error('PHOTO_DL', 'Erreur reprise téléchargements', { error: error.message });
  }
}

/**
 * ============================================
 * ENQUEUE ET PROCESS
 * ============================================
 */
/**
 * Mettre une photo en file de téléchargement.
 * @param {object} [options]
 * @param {string[]} [options.onlyIfStatus] - n'ajouter que si la photo est encore dans l'un de
 *   ces statuts au moment de l'ajout (rattrapage : son état a pu changer entre-temps)
 * @param {number} [options.priority] - priorité imposée (scan d'un participant)
 * @returns {Promise<boolean>} true si la photo a été ajoutée à la file
 */
export async function enqueueDownload(photoId, options = {}) {
  // Le serveur donne l'identifiant en nombre (190012), la base le rend en texte ("190012").
  // Sans cette conversion la même photo n'était pas reconnue dans la file et y entrait deux
  // fois (une fois par la synchro, une fois par le rattrapage ou le scan), donc téléchargée
  // deux fois.
  photoId = String(photoId);

  const photo = await db.getPhoto(photoId);

  if (!photo) {
    console.warn(`[PhotoDownload] Photo ${photoId} non trouvée en DB`);
    return false;
  }

  if (options.onlyIfStatus && !options.onlyIfStatus.includes(photo.status)) {
    return false;
  }

  const url = photo.remote_url || photo.url;
  if (!url) {
    console.error(`[PhotoDownload] ❌ Photo ${photoId} n'a pas d'URL!`);
    return false;
  }

  // Vérifier si déjà téléchargée. Le fichier local est une version allégée : son checksum ne
  // peut plus être comparé à celui du serveur (vérifié, lui, au moment du téléchargement).
  // Sa présence suffit ; un changement côté serveur est détecté par la synchro, qui repasse
  // la photo en « pending » avant de la remettre en file.
  if (photo.status === 'complete' && photo.local_path) {
    const localSize = await fs.stat(photo.local_path).then(s => s.size, () => 0);
    if (localSize > 0) {
      return false; // Fichier OK
    }
    console.log(`[PhotoDownload] 🔄 Fichier absent pour ${photoId}, re-téléchargement`);
    await db.updatePhotoStatus(photoId, 'pending');
  }

  // Déjà en cours de téléchargement : ne pas lancer un second téléchargement du même fichier
  if (activeTasks.has(photoId)) {
    return false;
  }

  // Vérifier si déjà en queue
  const queued = downloadQueue.find(item => item.id === photoId);
  if (queued) {
    if (options.priority > queued.priority) {
      queued.priority = options.priority;
    }
    return false;
  }

  // Vérifier la limite de queue (la photo reste « pending » en base : la surveillance la
  // remettra en file dès qu'il y aura de la place)
  if (downloadQueue.length >= CONFIG.MAX_QUEUE_SIZE) {
    console.warn(`[PhotoDownload] ⚠️ Queue pleine (${CONFIG.MAX_QUEUE_SIZE})`);
    return false;
  }

  downloadQueue.push({
    id: photoId,
    participantId: photo.participant_id,
    url: url,
    checksum: photo.checksum,
    size: photo.size_bytes,
    createdAt: new Date(photo.created_at || new Date()),
    priority: options.priority ?? calculatePriority(photo),
  });

  console.log(`[PhotoDownload] ⏳ ${photoId} ajouté à queue (total: ${downloadQueue.length})`);

  processQueue();
  return true;
}

function calculatePriority(photo) {
  const ageMs = Date.now() - new Date(photo.created_at || new Date()).getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  return Math.max(0, 100 - Math.floor(ageDays));
}

/**
 * Un participant vient de scanner son QR : ses photos pas encore téléchargées passent en tête
 * de file, et celles qui attendaient un retry planifié sont retentées tout de suite.
 */
export async function prioritizeParticipant(participantId) {
  if (!serviceStarted) {
    return { waiting: 0 };
  }

  const photos = await db.getPhotosForParticipant(participantId);

  // Photo notée « complete » dont le fichier a disparu du disque (dossier vidé à la main,
  // antivirus...) : sans ce contrôle elle s'afficherait cassée, pour toujours. On la remet en
  // attente, elle sera retéléchargée avec les autres.
  const missing = [];
  for (const photo of photos) {
    if (photo.status === 'complete' && photo.local_path) {
      const present = await fs.access(photo.local_path).then(() => true, () => false);
      if (!present) {
        await db.updatePhotoStatus(photo.id, 'pending');
        photo.status = 'pending';
        missing.push(photo.id);
      }
    }
  }
  if (missing.length > 0) {
    logger.warn('PHOTO_DL', `Scan: ${missing.length} photo(s) absente(s) du disque, retéléchargement`, {
      participantId,
      photoIds: missing.slice(0, 20)
    });
  }

  const waiting = photos.filter(p =>
    AWAITING_STATUSES.includes(p.status) || FAILED_STATUSES.includes(p.status)
  );

  if (waiting.length === 0) {
    return { waiting: 0 };
  }

  for (const photo of waiting) {
    await enqueueDownload(photo.id, { priority: SCAN_PRIORITY });
  }

  logger.info('PHOTO_DL', `Scan: ${waiting.length} photo(s) du participant pas encore téléchargée(s), passées en priorité`, {
    participantId,
    total: photos.length,
    waiting: waiting.length,
    statuses: waiting.map(p => `${p.id}:${p.status}`).slice(0, 20),
    active: activeTasks.size,
    queued: downloadQueue.length
  });

  return { waiting: waiting.length };
}

function processQueue() {
  if (!serviceStarted) {
    return;
  }

  while (
    downloadQueue.length > 0 &&
    activeTasks.size < CONFIG.MAX_CONCURRENT_DOWNLOADS
  ) {
    downloadQueue.sort((a, b) => b.priority - a.priority);

    const item = downloadQueue.shift();
    if (activeTasks.has(item.id)) {
      continue;
    }

    const task = {
      photoId: item.id,
      url: item.url,
      participantId: item.participantId,
      startedAt: Date.now(),
      step: 'start',
      controller: new AbortController(),
      abandoned: false,
    };
    activeTasks.set(item.id, task);

    downloadPhoto(item, task)
      .catch(error => {
        // Erreur hors du traitement normal (base de données, etc.). La photo reste « pending »
        // ou « downloading » en base : la surveillance la remettra en file.
        console.error(`[PhotoDownload] Erreur non gérée:`, error);
        if (!task.abandoned) {
          logger.error('PHOTO_DL', `Erreur inattendue téléchargement photo ${item.id}`, {
            photoId: item.id,
            step: task.step,
            error: error.message
          });
        }
      })
      .finally(() => {
        // Ne libérer que son propre emplacement : après une annulation par la surveillance,
        // l'entrée peut déjà appartenir à une nouvelle tentative de la même photo.
        if (activeTasks.get(item.id) === task) {
          activeTasks.delete(item.id);
        }
        // Enchaîner tout de suite sur la photo suivante
        processQueue();
      });
  }
}

/**
 * ============================================
 * SURVEILLANCE DE LA FILE
 * ============================================
 *
 * Trois rôles, toutes les 15 s :
 * 1. annuler et replanifier tout téléchargement « en cours » depuis trop longtemps ;
 * 2. remettre en file les photos en attente en base que la file en mémoire a perdues ;
 * 3. écrire l'état de la file dans le log, pour qu'un arrêt se voie autrement que par
 *    l'absence de lignes.
 */
async function superviseDownloads() {
  if (isSupervising || !serviceStarted) {
    return;
  }
  isSupervising = true;

  try {
    const now = Date.now();

    for (const task of [...activeTasks.values()]) {
      const ageMs = now - task.startedAt;
      if (ageMs > CONFIG.STUCK_DOWNLOAD_MS) {
        await abandonStuckTask(task, ageMs);
      }
    }

    if (now - lastReconcileAt >= CONFIG.RECONCILE_INTERVAL_MS) {
      lastReconcileAt = now;
      await requeueForgottenPhotos();
    }

    const isBusy = activeTasks.size > 0 || downloadQueue.length > 0;
    const logInterval = isBusy ? CONFIG.QUEUE_LOG_BUSY_INTERVAL_MS : CONFIG.QUEUE_LOG_IDLE_INTERVAL_MS;
    if (now - lastQueueLogAt >= logInterval) {
      lastQueueLogAt = now;
      await logQueueState();
    }

    processQueue();
  } catch (error) {
    console.error('[PhotoDownload] Erreur surveillance:', error.message);
    logger.error('PHOTO_DL', 'Erreur surveillance de la file', { error: error.message });
  } finally {
    isSupervising = false;
  }
}

/**
 * Libérer l'emplacement d'un téléchargement bloqué et replanifier la photo.
 * La tentative abandonnée est interrompue ; si elle se réveille plus tard, elle ne touche
 * plus à la base (task.abandoned).
 */
async function abandonStuckTask(task, ageMs) {
  task.abandoned = true;
  if (activeTasks.get(task.photoId) === task) {
    activeTasks.delete(task.photoId);
  }
  task.controller.abort();

  const ageSec = Math.round(ageMs / 1000);
  console.error(`[PhotoDownload] 🚨 ${task.photoId} bloqué depuis ${ageSec}s (étape ${task.step}), annulé`);
  logger.error('PHOTO_DL', `Téléchargement bloqué annulé: ${task.photoId}`, {
    photoId: task.photoId,
    ageSec,
    step: task.step,
    url: task.url
  });

  try {
    await handleDownloadError(
      task.photoId,
      task.url,
      task.participantId,
      new Error(`Téléchargement bloqué depuis ${ageSec}s (étape ${task.step})`),
      'STUCK'
    );
  } catch (error) {
    // La photo reste « downloading » en base : le rattrapage la remettra en file.
    logger.error('PHOTO_DL', `Erreur replanification photo bloquée ${task.photoId}`, {
      photoId: task.photoId,
      error: error.message
    });
  }
}

/**
 * Remettre en file les photos « pending » ou « downloading » en base qui ne sont ni dans la
 * file ni en cours : file pleine au moment de l'ajout, erreur avant le début du
 * téléchargement, tentative abandonnée dont la replanification a échoué...
 */
async function requeueForgottenPhotos() {
  const room = CONFIG.MAX_QUEUE_SIZE - downloadQueue.length;
  if (room <= 0) {
    return;
  }

  const candidates = await db.getPhotosAwaitingDownload(CONFIG.MAX_QUEUE_SIZE);
  const requeued = [];

  for (const candidate of candidates) {
    if (requeued.length >= room) break;
    const candidateId = String(candidate.id); // même forme que dans la file (voir enqueueDownload)
    if (activeTasks.has(candidateId) || downloadQueue.some(item => item.id === candidateId)) {
      continue;
    }
    const added = await enqueueDownload(candidateId, { onlyIfStatus: AWAITING_STATUSES });
    if (added) {
      requeued.push(candidateId);
    }
  }

  if (requeued.length > 0) {
    console.warn(`[PhotoDownload] ♻️ ${requeued.length} photo(s) oubliée(s) remise(s) en file`);
    logger.warn('PHOTO_DL', `${requeued.length} photo(s) en attente hors file, remise(s) en file`, {
      count: requeued.length,
      photoIds: requeued.slice(0, 10)
    });
  }
}

async function logQueueState() {
  const now = Date.now();
  const tasks = [...activeTasks.values()];
  const oldestStartedAt = tasks.reduce((min, t) => Math.min(min, t.startedAt), now);

  let dbCounts = null;
  try {
    dbCounts = await db.getDownloadBacklogCounts();
  } catch (error) {
    dbCounts = { error: error.message };
  }

  logger.info('PHOTO_DL', 'État de la file', {
    active: tasks.length,
    slots: CONFIG.MAX_CONCURRENT_DOWNLOADS,
    queued: downloadQueue.length,
    oldestActiveSec: tasks.length > 0 ? Math.round((now - oldestStartedAt) / 1000) : 0,
    activePhotos: tasks.map(t => `${t.photoId}:${t.step}:${Math.round((now - t.startedAt) / 1000)}s`),
    db: dbCounts,
    lastSuccessAt: lastSuccessAt ? lastSuccessAt.toISOString() : null,
    successes: downloadStats.successfulDownloads,
    failures: downloadStats.failedDownloads
  });
}

/**
 * ============================================
 * TÉLÉCHARGEMENT AVEC RETRY 4 PHASES
 * ============================================
 */
async function downloadPhoto(queueItem, task) {
  const { id: photoId, url, checksum, participantId } = queueItem;

  console.log(`[PhotoDownload] 📥 Téléchargement ${photoId}...`);

  const participantDir = getParticipantDir(participantId);
  const localPath = path.join(participantDir, `${photoId}.jpg`);
  // Un fichier temporaire par tentative. Avec un nom fixe, un fichier resté ouvert par une
  // tentative précédente (ou par un antivirus) est « en cours de suppression » sous Windows et
  // refuse toute réouverture (EPERM) : la relance échouait avant d'avoir écrit un octet.
  const attemptStamp = Date.now().toString(36);
  const partialPath = `${localPath}.${attemptStamp}${PARTIAL_EXT}`;
  const optimizedPath = `${localPath}.${attemptStamp}.light${PARTIAL_EXT}`;

  // Marquer comme downloading
  task.step = 'mark-downloading';
  await db.markPhotoDownloading(photoId);
  logger.logPhotoDownloadStart(photoId, url);

  try {
    task.step = 'disk-check';
    const diskCheck = await checkDiskSpace();
    if (task.abandoned) return;
    if (!diskCheck.hasSpace) {
      // Une mesure qui échoue renvoie aussi hasSpace=false : on n'alerte l'écran que sur
      // une mesure réelle, pour ne pas annoncer un disque plein qui ne l'est pas.
      if (typeof diskCheck.availableMB === 'number') {
        notifyDiskFull(Math.round(diskCheck.availableMB));
      }
      await handleDownloadError(photoId, url, participantId, new Error('DISK_FULL'), 'DISK_FULL');
      return;
    }

    await fs.mkdir(participantDir, { recursive: true });

    // Télécharger le fichier
    task.step = 'transfer';
    await downloadFile(url, partialPath, photoId, task.controller.signal);
    if (task.abandoned) return;

    // Vérifier l'intégrité
    task.step = 'checksum';
    const downloadedChecksum = await calculateFileSHA256(partialPath);
    if (task.abandoned) return;

    if (downloadedChecksum !== checksum) {
      console.error(`[PhotoDownload] ❌ Checksum INVALIDE: ${photoId}`);

      const photo = await db.getPhoto(photoId);
      const corruptCount = (photo?.corruption_count || 0) + 1;
      // Sans cet enregistrement le compteur repartait de zéro à chaque tentative : une photo
      // au checksum durablement faux était retéléchargée toutes les 15 s, indéfiniment.
      await db.incrementPhotoCorruption(photoId, `Checksum mismatch (${corruptCount})`);

      if (corruptCount >= CONFIG.MAX_CORRUPTION_COUNT) {
        downloadStats.corruptedDownloads++;
        await handleDownloadError(photoId, url, participantId,
          new Error(`Checksum fail x${corruptCount}`), 'CHECKSUM_FAIL');
      } else {
        // Retry rapide pour corruption
        const nextRetryAt = Math.floor(Date.now() / 1000) + 15;
        await db.updatePhotoRetryInfo(photoId, {
          retryCount: (photo?.retry_count || 0) + 1,
          retryPhase: 1,
          nextRetryAt,
          lastErrorCode: 'CHECKSUM_MISMATCH',
          lastErrorMessage: `Corruption détectée (${corruptCount}/${CONFIG.MAX_CORRUPTION_COUNT})`,
          status: 'failed_temp'
        });
        logger.warn('PHOTO_DL', `Checksum invalide photo ${photoId}, nouvelle tentative dans 15s`, {
          photoId,
          corruptCount,
          expected: checksum,
          received: downloadedChecksum
        });
      }
      return;
    }

    // Le fichier reçu est intègre. On n'en garde sur le disque qu'une version allégée : la
    // borne ne fait qu'afficher, l'impression part du fichier du serveur. Au moindre souci
    // (image illisible, résultat pas plus léger), on garde l'original tel quel.
    const originalSize = (await fs.stat(partialPath)).size;
    let fileToKeep = partialPath;

    if (imageOptimizer) {
      task.step = 'optimize';
      try {
        await imageOptimizer(partialPath, optimizedPath);
        // Pas de fichier produit : l'allégeur a choisi de laisser cette image telle quelle
        const optimizedSize = await fs.stat(optimizedPath).then(s => s.size, () => 0);
        if (optimizedSize > 0 && optimizedSize < originalSize) {
          fileToKeep = optimizedPath;
        }
      } catch (error) {
        logger.warn('PHOTO_DL', `Allègement impossible, original conservé: ${photoId}`, {
          photoId,
          error: error.message
        });
      }
      if (task.abandoned) return;
    }

    // ✅ Succès!
    task.step = 'finalize';
    await fs.rename(fileToKeep, localPath);
    const stats = await fs.stat(localPath);
    // Le checksum enregistré reste celui du fichier du serveur : c'est lui que la synchro compare
    await db.updatePhotoDownloadProgress(photoId, localPath, downloadedChecksum);

    downloadStats.successfulDownloads++;
    downloadStats.bytesDownloaded += originalSize;
    downloadStats.lastUpdate = new Date();
    lastSuccessAt = downloadStats.lastUpdate;

    console.log(`[PhotoDownload] ✅ ${photoId} téléchargé (${formatBytes(originalSize)} reçus, ${formatBytes(stats.size)} sur le disque)`);
    logger.logPhotoDownloadSuccess(photoId, localPath, stats.size, originalSize);

  } catch (error) {
    // Tentative annulée par la surveillance ou par l'arrêt du service : la suite de la vie de
    // la photo ne lui appartient plus.
    if (task.abandoned) return;

    // Le disque s'est rempli pendant l'écriture, malgré le contrôle préalable
    if (error.code === 'ENOSPC') {
      notifyDiskFull();
    }

    await handleDownloadError(photoId, url, participantId, error, error.code || 'UNKNOWN');
  } finally {
    // Nettoyer les fichiers temporaires (celui qui a été gardé est déjà renommé)
    try { await fs.unlink(partialPath); } catch (e) {}
    try { await fs.unlink(optimizedPath); } catch (e) {}
  }
}

/**
 * ============================================
 * GESTION DES ERREURS - STRATÉGIE 4 PHASES
 * ============================================
 */
async function handleDownloadError(photoId, url, participantId, error, errorCode) {
  downloadStats.totalAttempts++;
  downloadStats.failedDownloads++;

  const photo = await db.getPhoto(photoId);
  const currentRetryCount = (photo?.retry_count || 0) + 1;
  const currentPhase = photo?.retry_phase || 1;

  // Calculer la nouvelle phase et le prochain retry
  const { newPhase, newStatus, nextRetryAt } = calculateNextRetry(currentRetryCount, currentPhase);
  const nextRetryInSeconds = nextRetryAt ? Math.round(nextRetryAt - Date.now() / 1000) : 0;

  // Log détaillé
  const errorDetails = {
    photoId,
    url,
    participantId,
    retryCount: currentRetryCount,
    phase: currentPhase,
    newPhase,
    newStatus,
    nextRetryIn: `${nextRetryInSeconds}s`,
    nextRetryAt: nextRetryAt ? new Date(nextRetryAt * 1000).toISOString() : 'N/A',
    errorCode,
    errorMessage: error.message,
    timestamp: new Date().toISOString()
  };

  console.error(`[PhotoDownload] ❌ ${photoId} erreur: ${error.message}`);
  console.error(`[PhotoDownload] 📋 Phase ${currentPhase}→${newPhase}, retry #${currentRetryCount}, prochain dans ${nextRetryInSeconds}s`);

  // Log ERROR pour l'erreur de téléchargement
  logger.error('PHOTO_DL', `Échec téléchargement photo ${photoId}`, errorDetails);

  // Log INFO pour la planification du retry (permet de tracer dans les logs)
  logger.info('PHOTO_DL', `Retry planifié pour photo ${photoId}`, {
    photoId,
    retryCount: currentRetryCount,
    phase: newPhase,
    nextRetryIn: `${nextRetryInSeconds}s`,
    nextRetryAt: nextRetryAt ? new Date(nextRetryAt * 1000).toISOString() : 'N/A',
    errorCode
  });

  // Mettre à jour la DB avec la nouvelle planification
  await db.updatePhotoRetryInfo(photoId, {
    retryCount: currentRetryCount,
    retryPhase: newPhase,
    nextRetryAt,
    lastErrorCode: errorCode,
    lastErrorMessage: error.message,
    status: newStatus
  });

  // Log spécial pour passage en phase 4 (veille longue)
  if (newPhase === 4 && currentPhase < 4) {
    console.warn(`[PhotoDownload] ⚠️ ${photoId} passe en VEILLE LONGUE (retry toutes les 30min)`);
    logger.warn('PHOTO_DL', `Photo ${photoId} passe en veille longue`, {
      photoId,
      totalAttempts: currentRetryCount,
      lastError: error.message
    });
  }
}

/**
 * Calculer la prochaine phase et le timing de retry
 */
function calculateNextRetry(retryCount, currentPhase) {
  let phase = currentPhase;
  let attemptsInPhase = retryCount;

  // Calculer les tentatives cumulées pour chaque phase
  let cumulativeAttempts = 0;
  for (let p = 1; p < phase; p++) {
    cumulativeAttempts += RETRY_PHASES[p].maxAttempts;
  }
  attemptsInPhase = retryCount - cumulativeAttempts;

  // Vérifier si on doit passer à la phase suivante
  while (phase < 4 && attemptsInPhase >= RETRY_PHASES[phase].maxAttempts) {
    attemptsInPhase -= RETRY_PHASES[phase].maxAttempts;
    phase++;
  }

  const phaseConfig = RETRY_PHASES[phase];
  const delaySeconds = phaseConfig.delaySeconds;
  const nextRetryAt = Math.floor(Date.now() / 1000) + delaySeconds;

  // Déterminer le status
  let status = 'failed_temp';
  if (phase === 4) {
    status = 'failed_long_retry';
  }

  return { newPhase: phase, newStatus: status, nextRetryAt };
}

/**
 * ============================================
 * FORCER UN RETRY (BOUTON SUPPORT)
 * ============================================
 */
export async function forceRetry(photoId) {
  console.log(`[PhotoDownload] 🔄 Force retry pour ${photoId}`);

  await db.forcePhotoRetry(photoId);
  await enqueueDownload(photoId);

  logger.info('PHOTO_DL', 'Retry forcé par utilisateur', { photoId });

  return { success: true, message: `Photo ${photoId} remise en queue` };
}

/**
 * Forcer le retry de toutes les photos en échec
 */
export async function forceRetryAll() {
  console.log('[PhotoDownload] 🔄 Force retry TOUTES les photos en échec...');

  const failedPhotos = await db.getFailedPhotos(1000);
  let count = 0;

  for (const photo of failedPhotos) {
    await db.forcePhotoRetry(photo.id);
    await enqueueDownload(photo.id);
    count++;
  }

  logger.info('PHOTO_DL', 'Retry forcé pour toutes les photos', { count });
  console.log(`[PhotoDownload] ✅ ${count} photos remises en queue`);

  return { success: true, count };
}

/**
 * ============================================
 * FONCTIONS UTILITAIRES
 * ============================================
 */
/**
 * Télécharger une URL vers un fichier. Une seule tentative, bornée à DOWNLOAD_TIMEOUT_MS
 * (connexion ET transfert), interruptible par taskSignal.
 *
 * Garantie : au retour, succès ou échec, le fichier de destination est refermé. Un fichier
 * laissé ouvert après un timeout empêchait la relance de le rouvrir, et l'erreur d'ouverture,
 * que personne n'écoutait, laissait la relance attendre indéfiniment en occupant son
 * emplacement.
 */
async function downloadFile(url, destinationPath, photoId, taskSignal) {
  const controller = new AbortController();
  let abortCode = null;
  const abort = (code) => {
    if (!abortCode) {
      abortCode = code;
      controller.abort();
    }
  };

  const timeout = setTimeout(() => abort('TIMEOUT'), CONFIG.DOWNLOAD_TIMEOUT_MS);
  const onTaskAbort = () => abort('CANCELLED');
  if (taskSignal) {
    if (taskSignal.aborted) {
      onTaskAbort();
    } else {
      taskSignal.addEventListener('abort', onTaskAbort, { once: true });
    }
  }

  let writeStream = null;

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'PrintStation/1.0' },
    });

    console.log(`[PhotoDownload] 📊 HTTP ${response.status} ${response.statusText}`);

    if (!response.ok) {
      const errorDetails = {
        photoId, url,
        httpStatus: response.status,
        httpStatusText: response.statusText,
        contentType: response.headers.get('content-type'),
        timestamp: new Date().toISOString()
      };

      try {
        const errorBody = await response.text();
        errorDetails.responseBody = errorBody.substring(0, 500);
      } catch (e) {}

      logger.error('PHOTO_DL', `HTTP ${response.status} pour ${photoId}`, errorDetails);

      const err = new Error(`HTTP ${response.status} ${response.statusText}`);
      err.code = `HTTP_${response.status}`;
      throw err;
    }

    if (!response.body) {
      const err = new Error('Réponse HTTP sans contenu');
      err.code = 'EMPTY_BODY';
      throw err;
    }

    // pipeline() gère le backpressure, propage toute erreur de lecture OU d'écriture (dont
    // l'échec d'ouverture du fichier) et s'interrompt sur le signal.
    writeStream = fsSync.createWriteStream(destinationPath);
    await pipeline(Readable.fromWeb(response.body), writeStream, { signal: controller.signal });

    console.log(`[PhotoDownload] 📦 Reçu: ${formatBytes(writeStream.bytesWritten)}`);

  } catch (error) {
    if (abortCode === 'TIMEOUT') {
      const timeoutError = new Error(`Timeout après ${CONFIG.DOWNLOAD_TIMEOUT_MS / 1000}s`);
      timeoutError.code = 'TIMEOUT';
      logger.error('PHOTO_DL', `Timeout photo ${photoId}`, {
        photoId,
        url,
        receivedBytes: writeStream ? writeStream.bytesWritten : 0
      });
      throw timeoutError;
    }
    if (abortCode === 'CANCELLED') {
      const cancelError = new Error('Téléchargement annulé');
      cancelError.code = 'CANCELLED';
      throw cancelError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    if (taskSignal) {
      taskSignal.removeEventListener('abort', onTaskAbort);
    }
    // Critique sous Windows : tant que le fichier est ouvert, ni le renommage ni la
    // suppression qui suivent n'aboutissent vraiment.
    await closeWriteStream(writeStream);
  }
}

/**
 * Refermer un flux d'écriture et attendre que le fichier soit réellement libéré.
 */
function closeWriteStream(stream) {
  if (!stream || stream.closed) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const guard = setTimeout(resolve, CONFIG.STREAM_CLOSE_TIMEOUT_MS);
    stream.once('close', () => {
      clearTimeout(guard);
      resolve();
    });
    stream.once('error', () => {}); // une erreur de fermeture ne doit pas devenir une exception non gérée
    stream.destroy();
  });
}

async function calculateFileSHA256(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fsSync.createReadStream(filePath);

  return new Promise((resolve, reject) => {
    stream.on('data', (data) => hash.update(data));
    stream.on('end', () => resolve(`sha256:${hash.digest('hex')}`));
    stream.on('error', reject);
  });
}

async function ensureDirectories() {
  try {
    await fs.mkdir(MEDIAS_DIR, { recursive: true });
    console.log(`[PhotoDownload] 📁 Dossier: ${MEDIAS_DIR}`);
  } catch (error) {
    console.error('[PhotoDownload] Erreur création répertoires:', error);
  }
}

async function checkDiskSpace() {
  try {
    const stats = await fs.statfs(MEDIAS_DIR);
    const availableMB = (stats.bavail * stats.bsize) / (1024 * 1024);
    return { availableMB, hasSpace: availableMB > 100 };
  } catch (error) {
    console.error('[PhotoDownload] Erreur check espace:', error);
    return { hasSpace: false };
  }
}

async function recoverPartialDownloads() {
  try {
    console.log('[PhotoDownload] 🔍 Nettoyage fichiers partiels...');

    const entries = await fs.readdir(MEDIAS_DIR, { withFileTypes: true });
    let recovered = 0;

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const dirPath = path.join(MEDIAS_DIR, entry.name);
        const files = await fs.readdir(dirPath);

        for (const file of files) {
          if (file.endsWith(PARTIAL_EXT)) {
            await fs.unlink(path.join(dirPath, file));
            recovered++;
          }
        }
      }
    }

    if (recovered > 0) {
      console.log(`[PhotoDownload] 🗑️ ${recovered} fichiers partiels supprimés`);
    }
  } catch (error) {
    console.error('[PhotoDownload] Erreur récupération:', error);
  }
}

export function getDownloadStats() {
  return {
    ...downloadStats,
    queueLength: downloadQueue.length,
    activeDownloads: activeTasks.size,
  };
}

/**
 * Obtenir les infos de toutes les photos en échec (pour l'UI support)
 */
export async function getFailedPhotosInfo() {
  const photos = await db.getFailedPhotos(500);

  return photos.map(p => ({
    id: p.id,
    participantId: p.participant_id,
    fileName: p.file_name,
    status: p.status,
    retryCount: p.retry_count,
    retryPhase: p.retry_phase,
    phaseName: RETRY_PHASES[p.retry_phase]?.name || 'Inconnu',
    nextRetryAt: p.next_retry_at ? new Date(p.next_retry_at * 1000).toISOString() : null,
    nextRetryIn: p.next_retry_at ? Math.max(0, p.next_retry_at - Math.floor(Date.now() / 1000)) : null,
    lastErrorCode: p.last_error_code,
    lastErrorMessage: p.last_error,
    createdAt: p.created_at
  }));
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}
