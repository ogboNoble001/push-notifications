/* ============================================================
   app.js — Main application logic
   Registers SW, Push, Periodic Sync, Background Sync.
   All data read from IndexedDB, written by SW.
   ============================================================ */

import { getAllEvents, putEvent, clearAllEvents } from './db.js';

/* ─── VAPID public key placeholder ─────────────────────────
   Replace with your real VAPID public key from your backend.
   Generate with: npx web-push generate-vapid-keys
   ─────────────────────────────────────────────────────────── */
const IS_LOCAL = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

const BACKEND_URL = IS_LOCAL 
  ? 'http://localhost:3000' 
  : 'https://push-notifications-backend-htzm.onrender.com'; // Replace with your final Render URL if it changes

const VAPID_PUBLIC_KEY = 'BPYA2pexTJ5_4v8vCO8-kHmtAi3dhQgeWtNG-UOSI5UKucJSmBJfEM0MfNAGun9-h0UsTvFAIO_kO4WAYFjrRI8';

/* ─── ELEMENTS ────────────────────────────────────────────── */
const swStatus = document.getElementById('sw-status');
const pushStatus = document.getElementById('push-status');
const periodicStatus = document.getElementById('periodic-status');
const syncStatus = document.getElementById('sync-status');
const installBtn = document.getElementById('install-btn');
const pushBtn = document.getElementById('push-btn');
const syncBtn = document.getElementById('sync-btn');
const periodicBtn = document.getElementById('periodic-btn');
const simPushBtn = document.getElementById('sim-push-btn');
const simSyncBtn = document.getElementById('sim-sync-btn');
const clearBtn = document.getElementById('clear-btn');
const eventFeed = document.getElementById('event-feed');
const toastEl = document.getElementById('toast');

let deferredInstallPrompt = null;
let swRegistration = null;

/* ─── INIT ────────────────────────────────────────────────── */
(async function init() {
  await registerSW();
  await renderFeed();
  initInstallPrompt();
  listenToSW();
})();

/* ─── SERVICE WORKER REGISTRATION ────────────────────────── */
async function registerSW() {
  if (!('serviceWorker' in navigator)) {
    setStatus(swStatus, 'unsupported', '✗ Not supported');
    return;
  }
  
  try {
    swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    console.log('[App] SW registered', swRegistration);
    setStatus(swStatus, 'active', '✓ Registered');
    
    swRegistration.addEventListener('updatefound', () => {
      toast('New version available — refresh to update', 'info');
    });
  } catch (err) {
    console.error('[App] SW registration failed', err);
    setStatus(swStatus, 'error', '✗ Failed');
  }
}

/* ─── MESSAGES FROM SW ───────────────────────────────────── */
function listenToSW() {
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const { type, payload, trigger } = event.data || {};
    
    if (type === 'PUSH_RECEIVED') {
      toast(`📡 Push received: ${payload?.title}`, 'push');
      await renderFeed();
    }
    
    if (type === 'SYNC_COMPLETE') {
      toast(`🔄 Sync complete (${trigger})`, 'sync');
      await renderFeed();
    }
  });
}

/* ─── INSTALL PROMPT ─────────────────────────────────────── */
function initInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installBtn.removeAttribute('disabled');
    installBtn.classList.add('available');
  });
  
  window.addEventListener('appinstalled', () => {
    toast('✓ App installed!', 'success');
    installBtn.setAttribute('disabled', '');
    deferredInstallPrompt = null;
  });
}

installBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return toast('Already installed or not available', 'info');
  deferredInstallPrompt.prompt();
  const { outcome } = await deferredInstallPrompt.userChoice;
  if (outcome === 'accepted') toast('Installing...', 'success');
  deferredInstallPrompt = null;
});

/* ─── PUSH SUBSCRIPTION ──────────────────────────────────── */
pushBtn.addEventListener('click', async () => {
  if (!('PushManager' in window)) {
    return toast('Push not supported in this browser', 'error');
  }
  if (!swRegistration) return toast('SW not ready', 'error');
  
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    setStatus(pushStatus, 'error', '✗ Denied');
    return toast('Notification permission denied', 'error');
  }
  
  try {
    const existing = await swRegistration.pushManager.getSubscription();
    if (existing) {
      setStatus(pushStatus, 'active', '✓ Subscribed');
      return toast('Already subscribed to push', 'info');
    }
    
    const sub = await swRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
    
    console.log('[App] Push subscription:', JSON.stringify(sub));
    setStatus(pushStatus, 'active', '✓ Subscribed');
    toast('✓ Push subscribed — send the endpoint to your backend', 'success');
    
    /* In production: POST sub to your backend */
    await fetch(`${BACKEND_URL}/api/push/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) });
    
  } catch (err) {
    console.error('[App] Push subscribe failed', err);
    setStatus(pushStatus, 'error', '✗ Failed');
    toast(`Push error: ${err.message}`, 'error');
  }
});

/* ─── PERIODIC BACKGROUND SYNC ───────────────────────────── */
periodicBtn.addEventListener('click', async () => {
  if (!('periodicSync' in (swRegistration || {}))) {
    setStatus(periodicStatus, 'unsupported', '✗ Not supported');
    return toast('Periodic Background Sync not supported (try Chrome on Android)', 'error');
  }
  
  try {
    const perm = await navigator.permissions.query({ name: 'periodic-background-sync' });
    if (perm.state !== 'granted') {
      setStatus(periodicStatus, 'error', '✗ Permission denied');
      return toast('Periodic sync permission not granted', 'error');
    }
    
    await swRegistration.periodicSync.register('periodic-feed-refresh', {
      minInterval: 60 * 60 * 1000, // 1 hour minimum
    });
    
    setStatus(periodicStatus, 'active', '✓ Registered (hourly)');
    toast('✓ Periodic sync registered — browser controls timing', 'success');
  } catch (err) {
    console.error('[App] Periodic sync failed', err);
    setStatus(periodicStatus, 'error', '✗ Failed');
    toast(`Periodic sync error: ${err.message}`, 'error');
  }
});

/* ─── BACKGROUND SYNC (one-off) ─────────────────────────── */
syncBtn.addEventListener('click', async () => {
  if (!('SyncManager' in window)) {
    setStatus(syncStatus, 'unsupported', '✗ Not supported');
    return toast('Background Sync not supported in this browser', 'error');
  }
  if (!swRegistration) return toast('SW not ready', 'error');
  
  try {
    await swRegistration.sync.register('sync-feed');
    setStatus(syncStatus, 'active', '✓ Queued');
    toast('✓ Background sync queued — fires when online', 'success');
  } catch (err) {
    console.error('[App] Background sync failed', err);
    setStatus(syncStatus, 'error', '✗ Failed');
    toast(`Sync error: ${err.message}`, 'error');
  }
});

/* ─── SIMULATIONS (no backend needed) ───────────────────── */
simPushBtn.addEventListener('click', async () => {
  if (!swRegistration) return toast('SW not ready', 'error');
  const sw = await navigator.serviceWorker.ready;
  sw.active.postMessage({ type: 'SIMULATE_PUSH', message: 'Simulated push payload from the app' });
  toast('📡 Push simulation sent to SW', 'push');
});

simSyncBtn.addEventListener('click', async () => {
  if (!swRegistration) return toast('SW not ready', 'error');
  const sw = await navigator.serviceWorker.ready;
  sw.active.postMessage({ type: 'SIMULATE_SYNC' });
  toast('🔄 Sync simulation sent to SW', 'sync');
});

clearBtn.addEventListener('click', async () => {
  await clearAllEvents();
  await renderFeed();
  toast('Feed cleared', 'info');
});

/* ─── FEED RENDERING ─────────────────────────────────────── */
async function renderFeed() {
  const events = await getAllEvents();
  
  if (!events.length) {
    eventFeed.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⟳</div>
        <p>No events yet. Use the controls above to trigger SW events.</p>
      </div>`;
    return;
  }
  
  eventFeed.innerHTML = events.map(e => `
    <div class="event-card event-${e.type}" data-id="${e.id}">
      <div class="event-header">
        <span class="event-type-badge">${typeLabel(e.type)}</span>
        <span class="event-time">${formatTime(e.timestamp)}</span>
      </div>
      <div class="event-title">${e.title}</div>
      <div class="event-body">${e.body}</div>
    </div>
  `).join('');
}

/* ─── UTILITIES ──────────────────────────────────────────── */
function typeLabel(type) {
  const map = {
    'push': '📡 PUSH',
    'background-sync': '🔄 BG SYNC',
    'periodic-sync': '⏱ PERIODIC',
    'manual-trigger': '⚡ MANUAL',
  };
  return map[type] || type.toUpperCase();
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function setStatus(el, state, text) {
  el.textContent = text;
  el.className = `status-badge status-${state}`;
}

let toastTimer;

function toast(msg, type = 'info') {
  toastEl.textContent = msg;
  toastEl.className = `toast show toast-${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3500);
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return new Uint8Array([...raw].map(c => c.charCodeAt(0)));
}