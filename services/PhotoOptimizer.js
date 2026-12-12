/**
 * PhotoOptimizer.js - Allègement de la copie locale d'une photo
 *
 * Le serveur envoie des montages 2400x1800 presque pas compressés (2 à 4,5 Mo). La borne ne
 * s'en sert que pour l'affichage : l'impression part de l'adresse du fichier sur le serveur
 * (photo_url de la commande), jamais du fichier local. On enregistre donc sur le disque une
 * version réduite à la taille de l'écran et recompressée, environ 8 fois plus légère.
 *
 * Le fichier du serveur n'est pas modifié, et le téléchargement transfère toujours l'original :
 * le gain est sur le disque de la borne et sur la vitesse d'affichage, pas sur le réseau.
 *
 * Réglages optionnels (.env) :
 *   PHOTO_LOCAL_OPTIMIZE=false     désactive l'allègement (la borne garde l'original)
 *   PHOTO_LOCAL_MAX_SIDE=1920      plus grand côté de la copie locale, en pixels
 *   PHOTO_LOCAL_JPEG_QUALITY=85    qualité JPEG de la copie locale
 */

import { nativeImage } from 'electron';
import * as fs from 'fs/promises';

const DEFAULT_MAX_SIDE = 1920;
const DEFAULT_QUALITY = 85;

function readInt(value, fallback, min, max) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// Lus à l'appel et non au chargement du module : le .env n'est pas encore chargé à ce moment-là.
export function isPhotoOptimizationEnabled() {
  return process.env.PHOTO_LOCAL_OPTIMIZE !== 'false';
}

export function getPhotoOptimizationSettings() {
  return {
    maxSide: readInt(process.env.PHOTO_LOCAL_MAX_SIDE, DEFAULT_MAX_SIDE, 800, 6000),
    quality: readInt(process.env.PHOTO_LOCAL_JPEG_QUALITY, DEFAULT_QUALITY, 50, 95),
  };
}

/**
 * Lire l'orientation EXIF d'un JPEG.
 * Retourne null si le fichier n'est pas un JPEG, 1 si l'image est droite ou sans indication,
 * 2 à 8 si l'afficheur doit la tourner ou la retourner.
 */
export function readJpegOrientation(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xFF || buffer[1] !== 0xD8) return null;

  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xFF) return 1;
    const marker = buffer[offset + 1];
    if (marker === 0xFF) { offset++; continue; }            // octet de remplissage
    if (marker === 0xDA || marker === 0xD9) return 1;       // début de l'image : plus d'en-têtes

    const size = buffer.readUInt16BE(offset + 2);
    if (size < 2) return 1;

    if (marker === 0xE1 && buffer.toString('latin1', offset + 4, offset + 10) === 'Exif\0\0') {
      const tiff = offset + 10;
      const end = Math.min(buffer.length, offset + 2 + size);
      if (tiff + 8 > end) return 1;

      const littleEndian = buffer.toString('latin1', tiff, tiff + 2) === 'II';
      const u16 = (at) => (littleEndian ? buffer.readUInt16LE(at) : buffer.readUInt16BE(at));
      const u32 = (at) => (littleEndian ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));

      const ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > end) return 1;
      const entries = u16(ifd);
      for (let i = 0; i < entries; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > end) break;
        if (u16(entry) === 0x0112) return u16(entry + 8);
      }
      return 1;
    }

    offset += 2 + size;
  }
  return 1;
}

// Décodage, réduction et encodage sont synchrones et occupent le processus principal
// (0,1 à 0,5 s au total par photo). On rend la main entre chaque étape pour que l'écran et le
// terminal de paiement ne restent jamais bloqués d'un seul tenant.
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

/**
 * Écrire dans destinationPath une version allégée de l'image sourcePath.
 *
 * Retourne { skipped: raison } sans rien écrire quand l'image doit rester telle quelle, et lève
 * une erreur si elle est illisible : dans les deux cas l'appelant garde l'original.
 */
export async function optimizePhotoForKiosk(sourcePath, destinationPath) {
  const { maxSide, quality } = getPhotoOptimizationSettings();

  const original = await fs.readFile(sourcePath);

  // Le fichier local porte toujours l'extension .jpg, mais on ne recompresse en JPEG que ce
  // qui en est vraiment un : un PNG y perdrait sa transparence.
  const orientation = readJpegOrientation(original);
  if (orientation === null) {
    return { skipped: 'not-jpeg' };
  }
  // Une photo à tourner à l'affichage perdrait cette indication à la recompression et
  // apparaîtrait couchée : on la laisse intacte.
  if (orientation !== 1) {
    return { skipped: 'exif-orientation' };
  }

  const image = nativeImage.createFromBuffer(original);
  if (image.isEmpty()) {
    throw new Error('Image illisible');
  }

  const { width, height } = image.getSize();
  if (!width || !height) {
    throw new Error('Dimensions invalides');
  }

  await yieldToEventLoop();

  const scale = Math.min(1, maxSide / Math.max(width, height));
  const output = scale < 1
    ? image.resize({
        width: Math.round(width * scale),
        height: Math.round(height * scale),
        quality: 'best',
      })
    : image;

  await yieldToEventLoop();

  const buffer = output.toJPEG(quality);
  if (!buffer || buffer.length === 0) {
    throw new Error('Encodage JPEG vide');
  }

  await fs.writeFile(destinationPath, buffer);

  const finalSize = output.getSize();
  return {
    width: finalSize.width,
    height: finalSize.height,
    originalWidth: width,
    originalHeight: height,
    bytes: buffer.length,
    originalBytes: original.length,
  };
}
