/**
 * disk-full-alert.js - Popup d'alerte quand le disque de la borne est plein
 *
 * Le service de téléchargement (processus principal) signale DISK_FULL sur le canal
 * 'app:error'. Sans cette popup, les photos restaient simplement en attente à l'écran,
 * sans que personne ne sache pourquoi.
 */

import { state } from './state.js';
import { t } from './i18n.js';

// Chaque photo en échec est retentée (toutes les 15 s au début) : une fois la popup fermée,
// on laisse ce délai avant de la réafficher.
const COOLDOWN_MS = 5 * 60 * 1000;

// Pages où le client ne doit pas être interrompu : la popup attend qu'il en soit sorti.
const BUSY_PAGES = ['payment', 'form', 'thanks'];
const BUSY_RECHECK_MS = 3000;

const MODAL_ID = 'disk-full-modal';

let lastDismissedAt = 0;
let deferTimer = null;

function showDiskFullAlert(availableMB = null) {
  if (document.getElementById(MODAL_ID)) return;
  if (Date.now() - lastDismissedAt < COOLDOWN_MS) return;

  if (BUSY_PAGES.includes(state.page)) {
    if (!deferTimer) {
      deferTimer = setTimeout(() => {
        deferTimer = null;
        showDiskFullAlert(availableMB);
      }, BUSY_RECHECK_MS);
    }
    return;
  }

  // Mêmes classes que la popup d'erreur de paiement : même habillage d'alerte
  const modal = document.createElement('div');
  modal.id = MODAL_ID;
  modal.className = 'payment-error-modal';
  modal.innerHTML = `
    <div class="payment-error-overlay">
      <div class="payment-error-box">
        <div class="payment-error-icon">
          <svg viewBox="0 0 52 52" xmlns="http://www.w3.org/2000/svg">
            <circle cx="26" cy="26" r="25" fill="#ef4444"/>
            <path fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" d="M26 13 L26 30"/>
            <circle cx="26" cy="38" r="2.6" fill="#fff"/>
          </svg>
        </div>
        <h1 class="payment-error-title">${t('diskFullTitle')}</h1>
        <p class="payment-error-message">${t('diskFullMessage')}</p>
        <p class="payment-error-hint">${t('diskFullHint')}</p>
        <button class="payment-error-btn" id="diskFullBtn">${t('diskFullBtn')}</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector('#diskFullBtn').addEventListener('click', () => {
    lastDismissedAt = Date.now();
    modal.remove();
  });

  console.warn('[DiskFull] Popup disque plein affichée', { availableMB });
  window.photoAPI?.logger?.warn('DISK', 'Popup disque plein affichée', {
    availableMB,
    page: state.page
  });
}

/**
 * Brancher l'écoute de l'alerte disque plein (une seule fois, au démarrage)
 */
export function initDiskFullAlert() {
  if (!window.photoAPI?.onError) return;

  window.photoAPI.onError((error) => {
    if (error?.code === 'DISK_FULL') {
      showDiskFullAlert(error.availableMB ?? null);
    }
  });
}
