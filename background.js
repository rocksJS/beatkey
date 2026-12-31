/*
 * BeatKey service worker.
 *
 * Owns the capture session state, starts tab capture through the offscreen
 * document, watches the page (ads, pause, navigation), caches the last result
 * per video and relays analysis snapshots to the open popup via a long-lived
 * port. All lifecycle operations are serialised through `enqueue()` so rapid
 * open/close/retry clicks cannot leave a dangling capture behind.
 */

import {
  Y2MATE_HOME,
  extractYouTubeId,
  parseY2MateToken,
  buildY2MateInitUrl,
  buildY2MateConvertUrl,
  buildY2MateProgressUrl,
  buildY2MateFinalUrl,
  interpretY2MateResponse,
  describeHttpError,
  describeNetworkError,
  progressMessage,
  buildMp3Filename,
} from './mp3-service.js';

const OFFSCREEN_PATH = 'offscreen.html';
const CACHE_PREFIX = 'beatkey.cache.';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const LAST_VERIFIED_KEY = 'beatkey.lastVerified';
// Same readiness bar as the popup: a result is "fully verified" only once
// enough overlapping windows have been heard and the estimate is firm.
const READY_MIN_FRAMES = 8;
const READY_MIN_CONFIDENCE = 0.76;
const POPUP_GRACE_MS = 250;
const POLL_MS = 700;

/** @type {Map<chrome.runtime.Port, {tabId: number|null}>} */
const portInfos = new Map();

let current = null;
let sessionCounter = 0;
let popupCloseTimer = null;
let pollTimer = null;
let polling = false;
let pollGeneration = 0;
let lastBroadcastJson = '';
let opChain = null;
let lastVerified = null;
/** State of the "Download MP3" feature, shared with every popup. */
let mp3State = { status: 'idle' };
const MP3_REQUEST_TIMEOUT_MS = 150000;

const lastVerifiedLoaded = chrome.storage.local
  .get(LAST_VERIFIED_KEY)
  .then((stored) => {
    const entry = stored?.[LAST_VERIFIED_KEY];
    if (entry && entry.key) lastVerified = entry;
  })
  .catch(() => {});

// ---------------------------------------------------------------------------
// Small Chrome API helpers
// ---------------------------------------------------------------------------

function hasOffscreen() {
  return chrome.runtime
    .getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    })
    .then((contexts) => contexts.length > 0)
    .catch(() => false);
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'BeatKey captures the audio of the active tab and analyses its musical key locally.',
    });
  } catch (error) {
    // Another queued call may have created it in the meantime.
    if (!(await hasOffscreen())) throw error;
  }
}

function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

async function stopOffscreen() {
  if (!(await hasOffscreen())) return;
  try {
    await sendToOffscreen({ type: 'stop' });
  } catch {
    // The offscreen document may already be shutting down.
  }
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    // Already closed.
  }
}

function getMediaStreamId(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(streamId);
    });
  });
}

/**
 * Serialises all session lifecycle work. Analysis updates from the offscreen
 * document are handled separately and never enter this queue.
 */
function enqueue(task) {
  const run = () => Promise.resolve().then(task).catch((error) => {
    console.error('[BeatKey] background task failed:', error);
  });
  opChain = opChain ? opChain.then(run, run) : run();
  return opChain;
}

// ---------------------------------------------------------------------------
// URL / page helpers
// ---------------------------------------------------------------------------

function isCapturableUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'file:';
  } catch {
    return false;
  }
}

function isFileUrl(rawUrl) {
  try {
    return new URL(rawUrl).protocol === 'file:';
  } catch {
    return false;
  }
}

async function isAllowedFileSchemeAccess() {
  try {
    return Boolean(await chrome.extension.isAllowedFileSchemeAccess());
  } catch {
    return true;
  }
}

function fileAccessError(detail = '') {
  return {
    title: 'Нужно включить доступ к файлам',
    message: 'Откройте chrome://extensions, нажмите «Подробнее» у BeatKey и включите «Разрешить доступ к файлам». Затем снова нажмите на иконку BeatKey на вкладке с файлом.',
    detail,
  };
}

/** Stable cache key: YouTube videos are shared across reloads/tabs. */
function cacheKeyFor(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'file:') return `file:${decodeURIComponent(url.pathname)}`;
    const host = url.hostname.replace(/^(www|m|music)\./, '').toLowerCase();
    if (host === 'youtube.com' && url.pathname === '/watch') {
      const videoId = url.searchParams.get('v');
      if (videoId) return `yt:${videoId}`;
    }
    if (host === 'youtu.be') {
      const videoId = url.pathname.split('/').filter(Boolean)[0];
      if (videoId) return `yt:${videoId}`;
    }
    if (host === 'youtube.com' && /^\/(shorts|live)\//.test(url.pathname)) {
      const videoId = url.pathname.split('/').filter(Boolean)[1];
      if (videoId) return `yt:${videoId}`;
    }
    return `url:${url.origin}${url.pathname}`;
  } catch {
    return `raw:${rawUrl}`;
  }
}

/**
 * YouTube occasionally sets document.title to the raw URL for a moment during
 * SPA transitions ("youtube.com/watch?v=…"). Never show that as a video title.
 */
function looksLikeUrlTitle(title) {
  const t = String(title || '').trim();
  if (!t) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return true;
  if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(t)) return true;
  if (/^[a-z0-9-]+\.(com|ru|org|net|io|be|tv|me|music)\//i.test(t)) return true;
  return false;
}

function pageFromTab(tab) {
  let host = '';
  let url = tab.url || '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') {
      host = 'Локальный файл';
    } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      host = parsed.hostname.replace(/^www\./, '');
      if (host === 'music.youtube.com') host = 'YouTube Music';
      else if (host === 'youtube.com' || host === 'm.youtube.com') host = 'YouTube';
    } else {
      host = '';
    }
  } catch {
    host = '';
  }
  const rawTitle = String(tab.title || '').trim();
  let title = rawTitle && !looksLikeUrlTitle(rawTitle) ? rawTitle : '';
  if (isFileUrl(url)) {
    // Chrome's built-in media player titles the tab with a percent-encoded
    // file name ("%5Bfree%5D beat.mp3"). Prefer the decoded file name there.
    try {
      const fileName = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
      if (!title) {
        title = fileName;
      } else if (fileName) {
        let decodedTitle = '';
        try {
          decodedTitle = decodeURIComponent(rawTitle);
        } catch {
          decodedTitle = rawTitle;
        }
        if (decodedTitle === fileName) title = fileName;
      }
    } catch {
      // keep whatever title we already have
    }
  }
  return {
    title: title || 'Без названия',
    url,
    host,
    favIconUrl: tab.favIconUrl || '',
  };
}

/** Merges freshly polled tab metadata without letting a transient empty title win. */
function mergePageMeta(currentPage, freshPage) {
  const hasRealTitle = freshPage.title && freshPage.title !== 'Без названия';
  return {
    ...currentPage,
    ...freshPage,
    title: hasRealTitle ? freshPage.title : currentPage.title,
    favIconUrl: freshPage.favIconUrl || currentPage.favIconUrl,
  };
}

/**
 * Runs inside the inspected page (via chrome.scripting.executeScript).
 * Must be completely self-contained.
 */
function readPageMedia() {
  const host = location.hostname;
  const isYouTube = host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  // YouTube marks its in-player ad breaks with these classes. Only trust them
  // on YouTube itself so other sites can never trigger the "insert" state.
  const players = isYouTube ? Array.from(document.querySelectorAll('.html5-video-player')) : [];
  const isAd = players.some(
    (player) => player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'),
  );

  // On YouTube prefer the main player's own <video>; this avoids mistaking a
  // muted hover-preview for the real playback state.
  const allElements = Array.from(document.querySelectorAll('video, audio'));
  const playerVideos = players.flatMap((player) => Array.from(player.querySelectorAll('video')));
  const elements = playerVideos.length > 0 ? playerVideos : allElements;
  const active =
    elements.find((el) => !el.paused && !el.ended && el.readyState >= 2) ||
    elements.find((el) => !el.paused && !el.ended) ||
    elements[0] ||
    allElements[0] ||
    null;

  const info = {
    isYouTube,
    isAd,
    hasMedia: Boolean(active),
    playing: false,
    paused: null,
    muted: false,
  };

  if (active) {
    info.playing = !active.paused && !active.ended;
    info.paused = active.paused;
    info.muted = Boolean(active.muted || active.volume === 0);
  }
  return info;
}

async function readMediaState(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: readPageMedia,
    });
    return results?.[0]?.result || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Result cache (chrome.storage.session — survives service-worker restarts,
// cleared when the browser closes)
// ---------------------------------------------------------------------------

async function readCache(urlKey) {
  if (!urlKey) return null;
  const storageKey = CACHE_PREFIX + urlKey;
  try {
    const stored = await chrome.storage.session.get(storageKey);
    const entry = stored?.[storageKey];
    if (!entry) return null;
    if (!entry.savedAt || Date.now() - entry.savedAt > CACHE_TTL_MS) {
      chrome.storage.session.remove(storageKey).catch(() => {});
      return null;
    }
    return entry.result || null;
  } catch {
    return null;
  }
}

async function persistCurrent(force = false) {
  const cur = current;
  if (!cur || !cur.key || cur.phase === 'blocked' || cur.phase === 'error') return;
  const signature = `${cur.key.tonic}:${cur.key.mode}`;
  const now = Date.now();
  if (!force && signature === cur.lastPersistSignature && now - cur.lastPersistAt < 2500) return;
  cur.lastPersistSignature = signature;
  cur.lastPersistAt = now;

  const result = {
    key: cur.key,
    candidates: cur.candidates,
    chroma: cur.chroma,
    tuning: cur.tuning,
    bpm: cur.bpm || null,
    analyzedSeconds: cur.analyzedSeconds,
    usableFrames: cur.usableFrames,
  };
  try {
    await chrome.storage.session.set({
      [CACHE_PREFIX + cur.urlKey]: { savedAt: now, result },
    });
  } catch {
    // Cache is an optimisation; failing to write it must never break analysis.
  }
}

async function removeCache(urlKey) {
  if (!urlKey) return;
  try {
    await chrome.storage.session.remove(CACHE_PREFIX + urlKey);
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Last fully verified result (persists across tabs and browser restarts)
// ---------------------------------------------------------------------------

function isVerifiedKey(cur) {
  return Boolean(
    cur &&
      cur.key &&
      !cur.stale &&
      (cur.usableFrames || 0) >= READY_MIN_FRAMES &&
      (cur.key.confidence || 0) >= READY_MIN_CONFIDENCE,
  );
}

function lastVerifiedSignatureOf(cur) {
  if (!cur || !cur.key) return '';
  const title = cur.page?.title || '';
  const bpm = cur.bpm?.bpm || '';
  return `${cur.urlKey}|${cur.key.tonic}:${cur.key.mode}|${bpm}|${title}`;
}

async function persistLastVerified(force = false) {
  const cur = current;
  if (!isVerifiedKey(cur)) return;
  const signature = lastVerifiedSignatureOf(cur);
  if (!force && signature === cur.lastVerifiedSignature) return;
  cur.lastVerifiedSignature = signature;
  const record = {
    savedAt: Date.now(),
    key: cur.key,
    candidates: cur.candidates || [],
    chroma: cur.chroma || null,
    tuning: cur.tuning || null,
    bpm: cur.bpm || null,
    analyzedSeconds: cur.analyzedSeconds || 0,
    usableFrames: cur.usableFrames || 0,
    page: {
      title: cur.page?.title || '',
      url: cur.page?.url || '',
      host: cur.page?.host || '',
      favIconUrl: cur.page?.favIconUrl || '',
    },
  };
  lastVerified = record;
  try {
    await chrome.storage.local.set({ [LAST_VERIFIED_KEY]: record });
  } catch {
    // Remembering the previous result is best-effort and must never break analysis.
  }
}

// ---------------------------------------------------------------------------
// State -> popup
// ---------------------------------------------------------------------------

function publicState() {
  if (!current) return { phase: 'idle', mp3: mp3State };
  const cur = current;
  return {
    mp3: mp3State,
    phase: cur.phase,
    stale: cur.stale,
    tabId: cur.tabId,
    page: cur.page,
    media: cur.media,
    tabMuted: cur.tabMuted,
    key: cur.key,
    candidates: cur.candidates,
    chroma: cur.chroma,
    tuning: cur.tuning,
    bpm: cur.bpm || null,
    analyzedSeconds: cur.analyzedSeconds,
    usableFrames: cur.usableFrames,
    hasSignal: cur.hasSignal,
    error: cur.error,
    startedAt: cur.startedAt,
    lastVerified,
    updatedAt: Date.now(),
  };
}

function broadcast(force = false) {
  const state = publicState();
  const serialised = JSON.stringify(state);
  if (!force && serialised === lastBroadcastJson) return;
  lastBroadcastJson = serialised;

  for (const [port, info] of portInfos) {
    try {
      if (!current || info.tabId === current.tabId) {
        port.postMessage({ type: 'state', state });
      } else {
        port.postMessage({ type: 'inactive' });
      }
    } catch {
      portInfos.delete(port);
    }
  }
}

function countPortsForTab(tabId) {
  let count = 0;
  for (const info of portInfos.values()) {
    if (info.tabId === tabId) count += 1;
  }
  return count;
}

function attachedPortCount() {
  return current ? countPortsForTab(current.tabId) : 0;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function captureErrorMessage(error, pageUrl = '') {
  const detail = String(error?.message || error || 'Unknown error');
  const lower = detail.toLowerCase();
  const filePage = isFileUrl(pageUrl);

  if (
    lower.includes('permission dismissed') ||
    lower.includes('notallowed') ||
    lower.includes('not allowed')
  ) {
    if (filePage) return fileAccessError(detail);
    return {
      title: 'Chrome не дал доступ к звуку',
      message: 'Закройте окно BeatKey и снова нажмите на иконку расширения. Если не поможет — обновите вкладку с видео.',
      detail,
    };
  }
  if (lower.includes('not been invoked') || lower.includes('activetab') || lower.includes('permission')) {
    if (filePage) return fileAccessError(detail);
    return {
      title: 'Нужно нажать на иконку ещё раз',
      message: 'Chrome не выдал доступ к этой вкладке. Закройте окно BeatKey и снова нажмите на иконку расширения.',
      detail,
    };
  }
  if (
    lower.includes('chrome://') ||
    lower.includes('chrome-extension://') ||
    lower.includes('webstore') ||
    lower.includes('cannot be captured') ||
    lower.includes('not capturable') ||
    lower.includes('not supported')
  ) {
    if (filePage) return fileAccessError(detail);
    return {
      title: 'На этой странице захват недоступен',
      message: 'BeatKey работает на YouTube, в локальных файлах и на других обычных сайтах с видео. Откройте вкладку с видео или файлом и нажмите на иконку ещё раз.',
      detail,
    };
  }
  if (lower.includes('no tab with id') || lower.includes('tab was closed') || lower.includes('closed')) {
    return {
      title: 'Вкладка закрыта',
      message: 'Откройте вкладку с видео и нажмите на иконку BeatKey.',
      detail,
    };
  }
  if (lower.includes('active stream') || lower.includes('already') || lower.includes('another extension')) {
    return {
      title: 'Не удалось начать захват звука',
      message: 'Возможно, звук этой вкладки уже захватывает другое расширение или программа. Остановите её и попробуйте снова.',
      detail,
    };
  }
  return {
    title: 'Не удалось начать прослушивание',
    message: 'Попробуйте ещё раз. Если ошибка повторяется — обновите вкладку с видео и нажмите на иконку BeatKey.',
    detail,
  };
}

function failCurrent(gen, title, message, detail = '') {
  if (!current || current.sessionId !== gen) return;
  stopPolling();
  current.phase = 'error';
  current.alive = false;
  current.blocked = false;
  current.stale = false;
  current.key = null;
  current.candidates = [];
  current.chroma = null;
  current.tuning = null;
  current.hasSignal = false;
  current.error = { title, message, detail };
  broadcast(true);
}

function makeErrorState(tabId, page, error) {
  return {
    sessionId: ++sessionCounter,
    tabId,
    urlKey: '',
    page,
    media: null,
    tabMuted: false,
    phase: 'error',
    stale: false,
    blocked: false,
    alive: false,
    key: null,
    candidates: [],
    chroma: null,
    tuning: null,
    analyzedSeconds: 0,
    usableFrames: 0,
    hasSignal: false,
    error,
    startedAt: Date.now(),
    lastPersistSignature: '',
    lastPersistAt: 0,
  };
}

function makeWaitingState(tabId, page) {
  return {
    sessionId: ++sessionCounter,
    tabId,
    urlKey: '',
    page,
    media: null,
    tabMuted: false,
    phase: 'waiting',
    stale: false,
    blocked: false,
    alive: false,
    key: null,
    candidates: [],
    chroma: null,
    tuning: null,
    analyzedSeconds: 0,
    usableFrames: 0,
    hasSignal: false,
    error: null,
    startedAt: Date.now(),
    lastPersistSignature: '',
    lastPersistAt: 0,
    lastVerifiedSignature: '',
  };
}

function isUnavailablePageError(error) {
  const detail = String(error?.message || error || '').toLowerCase();
  return (
    detail.includes('chrome://') ||
    detail.includes('chrome-extension://') ||
    detail.includes('webstore') ||
    detail.includes('cannot be captured') ||
    detail.includes('not capturable') ||
    detail.includes('not supported')
  );
}

// ---------------------------------------------------------------------------
// Polling: ads, pause, navigation, metadata
// ---------------------------------------------------------------------------

function stopPolling() {
  polling = false;
  pollGeneration += 1;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  polling = true;
  const myGeneration = pollGeneration;
  const tick = () => {
    if (!polling || myGeneration !== pollGeneration) return;
    enqueue(async () => {
      if (!polling || myGeneration !== pollGeneration) return;
      await pollOnce();
      // startFlow() may have restarted polling while pollOnce() was running.
      if (polling && myGeneration === pollGeneration) {
        pollTimer = setTimeout(tick, POLL_MS);
      }
    });
  };
  pollTimer = setTimeout(tick, POLL_MS);
}

async function handleAdStart(cur) {
  await persistCurrent(true);
  await persistLastVerified(true);
  cur.phase = 'blocked';
  cur.blocked = true;
  cur.stale = false;
  cur.key = null;
  cur.candidates = [];
  cur.chroma = null;
  cur.tuning = null;
  cur.hasSignal = false;
  cur.analyzedSeconds = 0;
  cur.usableFrames = 0;
  cur.error = null;
  cur.startedAt = Date.now();
  cur.lastPersistSignature = '';
  cur.lastPersistAt = 0;
  cur.lastVerifiedSignature = '';
  try {
    await sendToOffscreen({ type: 'set-blocked', blocked: true, sessionId: cur.sessionId });
  } catch {
    // Polling will surface a dead capture through 'capture-ended' or retry.
  }
  broadcast(true);
}

async function handleAdEnd(cur) {
  cur.blocked = false;
  cur.phase = 'listening';
  cur.stale = false;
  cur.key = null;
  cur.candidates = [];
  cur.chroma = null;
  cur.tuning = null;
  cur.hasSignal = false;
  cur.analyzedSeconds = 0;
  cur.usableFrames = 0;
  cur.lastVerifiedSignature = '';
  cur.startedAt = Date.now();
  try {
    await sendToOffscreen({ type: 'set-blocked', blocked: false, sessionId: cur.sessionId });
  } catch {
    // handled by capture-ended
  }
  broadcast(true);
}

async function pollOnce() {
  const cur = current;
  if (!cur || cur.phase === 'error' || !cur.alive) return;
  const gen = cur.sessionId;

  let tab;
  try {
    tab = await chrome.tabs.get(cur.tabId);
  } catch {
    await stopOffscreen();
    failCurrent(gen, 'Вкладка закрыта', 'Откройте вкладку с видео и нажмите на иконку BeatKey.', '');
    return;
  }
  if (!current || current.sessionId !== gen) return;

  const page = pageFromTab(tab);
  const newUrlKey = page.url ? cacheKeyFor(page.url) : cur.urlKey;

  // YouTube is a single-page app: "next video" changes the URL without a
  // reload. Capture survives navigation, so starting over is enough.
  if (page.url && newUrlKey !== cur.urlKey && countPortsForTab(cur.tabId) > 0) {
    await startFlow(cur.tabId);
    return;
  }

  let changed = false;
  const mergedPage = mergePageMeta(cur.page, page);
  if (mergedPage.title !== cur.page.title || mergedPage.favIconUrl !== cur.page.favIconUrl) {
    cur.page = mergedPage;
    changed = true;
  }
  const tabMuted = Boolean(tab.mutedInfo?.muted);
  if (tabMuted !== cur.tabMuted) {
    cur.tabMuted = tabMuted;
    changed = true;
  }

  const media = await readMediaState(cur.tabId);
  if (!current || current.sessionId !== gen) return;

  if (media) {
    const wasAd = Boolean(cur.media?.isAd);
    cur.media = media;
    if (cur.phase === 'waiting' && media.hasMedia) {
      cur.phase = 'listening';
      cur.startedAt = Date.now();
      changed = true;
    }
    if (media.isAd && !wasAd && cur.phase !== 'blocked') {
      await handleAdStart(cur);
      return;
    }
    if (!media.isAd && cur.phase === 'blocked') {
      await handleAdEnd(cur);
      return;
    }
    if (wasAd !== media.isAd) changed = true;
  }

  if (changed) broadcast();
}

// ---------------------------------------------------------------------------
// Start / stop / reset
// ---------------------------------------------------------------------------

function resetResultFields(cur) {
  cur.key = null;
  cur.candidates = [];
  cur.chroma = null;
  cur.tuning = null;
  cur.bpm = null;
  cur.hasSignal = false;
  cur.analyzedSeconds = 0;
  cur.usableFrames = 0;
  cur.stale = false;
  cur.error = null;
  cur.lastPersistSignature = '';
  cur.lastPersistAt = 0;
  cur.lastVerifiedSignature = '';
}

async function startFlow(tabId) {
  if (countPortsForTab(tabId) === 0) return;
  if (popupCloseTimer) {
    clearTimeout(popupCloseTimer);
    popupCloseTimer = null;
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (error) {
    await stopOffscreen();
    stopPolling();
    const info = captureErrorMessage(error);
    current = makeErrorState(tabId, { title: 'Вкладка недоступна', url: '', host: '', favIconUrl: '' }, info);
    broadcast(true);
    return;
  }

  if (countPortsForTab(tabId) === 0) return;

  const page = pageFromTab(tab);
  const urlKey = page.url ? cacheKeyFor(page.url) : '';

  if (!isCapturableUrl(page.url)) {
    await stopOffscreen();
    stopPolling();
    await lastVerifiedLoaded;
    current = makeWaitingState(tabId, page);
    broadcast(true);
    return;
  }

  if (isFileUrl(page.url) && !(await isAllowedFileSchemeAccess())) {
    if (countPortsForTab(tabId) === 0) return;
    await stopOffscreen();
    stopPolling();
    current = makeErrorState(tabId, page, fileAccessError(page.url));
    broadcast(true);
    return;
  }

  // Popup reconnected / reopened while the same session is still running:
  // reuse it and simply resume updates.
  const stillAlive = current && current.tabId === tabId && current.urlKey === urlKey && current.alive;
  if (stillAlive && current.phase !== 'error' && (await hasOffscreen())) {
    current.page = mergePageMeta(current.page, page);
    startPolling();
    broadcast(true);
    return;
  }

  // Tear down any previous capture before starting a new one.
  const gen = ++sessionCounter;
  stopPolling();
  await stopOffscreen();

  if (countPortsForTab(tabId) === 0) return;

  const media = await readMediaState(tabId);
  const tabMuted = Boolean(tab.mutedInfo?.muted);
  const cached = await readCache(urlKey);
  const blocked = Boolean(media?.isAd);
  const emptyPage = !media || !media.hasMedia;
  const now = Date.now();
  await lastVerifiedLoaded;

  const base = {
    sessionId: gen,
    tabId,
    urlKey,
    page,
    media,
    tabMuted,
    phase: 'starting',
    stale: false,
    blocked,
    alive: false,
    key: null,
    candidates: [],
    chroma: null,
    tuning: null,
    bpm: null,
    analyzedSeconds: 0,
    usableFrames: 0,
    hasSignal: false,
    error: null,
    startedAt: now,
    lastPersistSignature: '',
    lastPersistAt: 0,
    lastVerifiedSignature: '',
  };

  if (blocked) {
    base.phase = 'blocked';
  } else if (cached?.key && !emptyPage) {
    base.key = cached.key;
    base.candidates = cached.candidates || [];
    base.chroma = cached.chroma || null;
    base.tuning = cached.tuning || null;
    base.bpm = cached.bpm || null;
    base.analyzedSeconds = cached.analyzedSeconds || 0;
    base.usableFrames = cached.usableFrames || 0;
    base.stale = true;
  } else if (emptyPage) {
    base.phase = 'waiting';
  }

  current = base;
  broadcast(true);

  if (countPortsForTab(tabId) === 0) {
    current = null;
    broadcast(true);
    return;
  }

  let streamId;
  try {
    streamId = await getMediaStreamId(tabId);
  } catch (error) {
    if (!current || current.sessionId !== gen) return;
    await stopOffscreen();
    if (isUnavailablePageError(error) && !isFileUrl(page.url)) {
      stopPolling();
      await lastVerifiedLoaded;
      current = makeWaitingState(tabId, page);
      broadcast(true);
      return;
    }
    const info = captureErrorMessage(error, page.url);
    failCurrent(gen, info.title, info.message, info.detail);
    return;
  }
  if (!current || current.sessionId !== gen) return;

  if (countPortsForTab(tabId) === 0) {
    current = null;
    broadcast(true);
    return;
  }

  try {
    await ensureOffscreen();
    const ack = await sendToOffscreen({
      target: 'offscreen',
      type: 'start',
      sessionId: gen,
      streamId,
      blocked,
    });
    if (!ack?.ok) throw new Error(ack?.error || 'Offscreen document did not start the capture');
  } catch (error) {
    if (!current || current.sessionId !== gen) return;
    await stopOffscreen();
    const info = captureErrorMessage(error, page.url);
    failCurrent(gen, info.title, info.message, info.detail);
    return;
  }

  if (!current || current.sessionId !== gen) return;

  if (countPortsForTab(tabId) === 0) {
    await stopFlow();
    return;
  }

  current.alive = true;
  if (!current.blocked && current.phase === 'starting') {
    current.phase = 'listening';
    current.startedAt = Date.now();
  }
  startPolling();
  broadcast(true);
}

async function stopFlow() {
  if (current) {
    await persistCurrent(true);
    await persistLastVerified(true);
  }
  stopPolling();
  const gen = current?.sessionId;
  if (gen) current.sessionId = -1; // invalidate in-flight messages
  await stopOffscreen();
  current = null;
  broadcast(true);
}

async function resetFlow(tabId) {
  const cur = current;
  if (!cur || cur.phase === 'error' || cur.tabId !== tabId) {
    await startFlow(tabId);
    return;
  }
  if (attachedPortCount() === 0) return;

  await removeCache(cur.urlKey);
  resetResultFields(cur);
  cur.startedAt = Date.now();

  if (cur.phase === 'blocked') {
    // Nothing to reset in the detector: it is already paused while the ad runs.
    broadcast(true);
    return;
  }

  try {
    const ack = await sendToOffscreen({ type: 'reset', sessionId: cur.sessionId });
    if (!ack?.ok) throw new Error(ack?.error || 'reset failed');
    cur.phase = 'listening';
    broadcast(true);
  } catch {
    // The offscreen document died — rebuild the capture transparently.
    await startFlow(tabId);
  }
}

// ---------------------------------------------------------------------------
// MP3 download through Y2Mate (y2-mate.sc) — nothing to install locally
// ---------------------------------------------------------------------------

const Y2MATE_POLL_MS = 2500;
const Y2MATE_MAX_POLLS = 50; // ~2 minutes

class Mp3UserError extends Error {}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mp3ErrorText(message) {
  return `${message} Если не получится, откройте Y2Mate вручную: шестерёнка → «Открыть Y2Mate вручную».`;
}

async function fetchY2MateJson(url, headers, signal) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal,
    cache: 'no-store',
    credentials: 'omit',
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const hasServiceError = data && typeof data === 'object' && Number(data.error) > 0;
  if (!response.ok && !hasServiceError) throw new Mp3UserError(describeHttpError(response.status));
  return data;
}

function setMp3State(next) {
  mp3State = { status: 'idle', ...next };
  lastBroadcastJson = '';
  broadcast(true);
}

function describeDownloadInterruption(reason) {
  const code = String(reason || 'UNKNOWN');
  if (/SERVER_FORBIDDEN|SERVER_BAD_CONTENT|SERVER_FAILED/i.test(code)) {
    return 'Сервис запретил скачивание файла или ссылка устарела. Попробуйте ещё раз.';
  }
  if (/NETWORK|TIMEOUT|CRASH/i.test(code)) {
    return 'Загрузка прервалась из-за сети. Проверьте соединение и попробуйте ещё раз.';
  }
  if (/USER_CANCELED|USER_SHUTDOWN/i.test(code)) {
    return 'Скачивание отменено.';
  }
  if (/FILE_/.test(code)) {
    return 'Не удалось сохранить файл в папку загрузок.';
  }
  return `Загрузка прервалась (${code}). Попробуйте ещё раз.`;
}

async function startMp3Download(message) {
  if (mp3State.status === 'requesting' || mp3State.status === 'downloading') return;

  const videoId = extractYouTubeId(message.url || '');
  if (!videoId) {
    setMp3State({
      status: 'error',
      message: 'Эта кнопка работает только на YouTube: откройте видео и нажмите «Скачать MP3» ещё раз.',
    });
    return;
  }

  setMp3State({ status: 'requesting', message: 'Ссылка скопирована. Отправляю её в Y2Mate…' });

  const controller = new AbortController();
  const overall = setTimeout(() => controller.abort(), MP3_REQUEST_TIMEOUT_MS);
  const signal = controller.signal;

  try {
    // 1. Home page -> short-lived init token.
    const home = await fetch(Y2MATE_HOME, {
      headers: { Accept: 'text/html' },
      signal,
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!home.ok) throw new Mp3UserError(describeHttpError(home.status));
    const token = parseY2MateToken(await home.text());
    if (!token) throw new Mp3UserError('Y2Mate изменил формат страницы. Попробуйте ещё раз позже.');

    // 2. Init -> signed convert URL.
    const initData = await fetchY2MateJson(
      buildY2MateInitUrl(),
      { 'X-Init-Token': `${token.signature},${token.expires}` },
      signal,
    );
    const init = interpretY2MateResponse(initData, 'init');
    if (!init.ok) throw new Mp3UserError(init.message);

    // 3. Convert hops -> progress + download URLs.
    let convertUrl = init.convertUrl;
    let conversion = null;
    let serviceTitle = '';
    for (let hop = 0; hop < 5; hop += 1) {
      const convertData = await fetchY2MateJson(buildY2MateConvertUrl(convertUrl, videoId), {}, signal);
      const step = interpretY2MateResponse(convertData, 'convert');
      if (!step.ok) throw new Mp3UserError(step.message);
      if (step.redirectUrl) {
        convertUrl = step.redirectUrl;
        continue;
      }
      conversion = step;
      serviceTitle = step.title || '';
      break;
    }
    if (!conversion) throw new Mp3UserError('Y2Mate слишком долго перенаправляет запрос. Попробуйте ещё раз.');

    // 4. Poll conversion progress until Y2Mate reports progress == 3.
    let lastProgress = -1;
    let title = serviceTitle;
    for (let i = 0; i < Y2MATE_MAX_POLLS; i += 1) {
      const progressData = await fetchY2MateJson(buildY2MateProgressUrl(conversion.progressUrl), {}, signal);
      const step = interpretY2MateResponse(progressData, 'progress');
      if (!step.ok) throw new Mp3UserError(step.message);
      if (step.title) title = step.title;
      if (step.progress !== lastProgress) {
        lastProgress = step.progress;
        setMp3State({ status: 'requesting', message: progressMessage(step.progress) });
      }
      if (step.progress >= 3) break;
      if (i === Y2MATE_MAX_POLLS - 1) throw new Mp3UserError('Y2Mate не успел сконвертировать видео. Попробуйте ещё раз.');
      await delay(Y2MATE_POLL_MS);
    }

    // 5. Hand the finished MP3 link to Chrome's download manager.
    const finalUrl = buildY2MateFinalUrl(conversion.downloadUrl, videoId);
    if (!finalUrl) throw new Mp3UserError('Y2Mate не выдал ссылку на скачивание.');
    const filename = buildMp3Filename(message.title || title || '', message.key || null, 'BeatKey.mp3', message.bpm);
    mp3State = {
      status: 'downloading',
      message: `Скачиваю MP3: ${filename}`,
      filename,
      downloadId: null,
    };
    lastBroadcastJson = '';
    broadcast(true);

    let downloadId;
    try {
      downloadId = await chrome.downloads.download({
        url: finalUrl,
        filename,
        saveAs: false,
        conflictAction: 'uniquify',
      });
    } catch (error) {
      setMp3State({
        status: 'error',
        message: `Не удалось начать скачивание: ${error?.message || 'ошибка загрузки'}.`,
      });
      return;
    }
    if (mp3State.status === 'downloading') mp3State.downloadId = downloadId;
    lastBroadcastJson = '';
    broadcast(true);
  } catch (error) {
    const base = error instanceof Mp3UserError ? error.message : describeNetworkError(error);
    setMp3State({ status: 'error', message: mp3ErrorText(base) });
  } finally {
    clearTimeout(overall);
  }
}

if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    if (!mp3State.downloadId || delta.id !== mp3State.downloadId) return;
    // chrome.downloads may pick the server's Content-Disposition filename;
    // keep the reported name in sync with the real file.
    if (delta.filename?.current && mp3State.status === 'downloading') {
      const base = String(delta.filename.current).split(/[\\/]/).pop();
      if (base) mp3State.filename = base;
    }
    const state = delta.state?.current;
    if (state === 'complete') {
      mp3State = {
        status: 'done',
        message: `MP3 сохранён: ${mp3State.filename || 'файл в папке загрузок'}`,
        filename: mp3State.filename || '',
      };
      lastBroadcastJson = '';
      broadcast(true);
    } else if (state === 'interrupted') {
      setMp3State({
        status: 'error',
        message: describeDownloadInterruption(delta.error?.current),
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Popup ports
// ---------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup') return;
  const info = { tabId: null };
  portInfos.set(port, info);

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'start' && Number.isInteger(message.tabId)) {
      info.tabId = message.tabId;
      if (popupCloseTimer) {
        clearTimeout(popupCloseTimer);
        popupCloseTimer = null;
      }
      enqueue(() => startFlow(message.tabId));
    } else if (message.type === 'retry' && Number.isInteger(info.tabId)) {
      enqueue(() => startFlow(info.tabId));
    } else if (message.type === 'reset' && Number.isInteger(info.tabId)) {
      enqueue(() => resetFlow(info.tabId));
    } else if (message.type === 'mp3-download') {
      startMp3Download(message).catch((error) => {
        console.error('[BeatKey] MP3 download failed:', error);
        setMp3State({ status: 'error', message: 'Не удалось запустить скачивание MP3. Попробуйте ещё раз.' });
      });
    }
  });

  port.onDisconnect.addListener(() => {
    portInfos.delete(port);
    if (current && info.tabId === current.tabId && attachedPortCount() === 0) {
      if (popupCloseTimer) clearTimeout(popupCloseTimer);
      popupCloseTimer = setTimeout(() => {
        popupCloseTimer = null;
        enqueue(async () => {
          if (current && attachedPortCount() === 0) await stopFlow();
        });
      }, POPUP_GRACE_MS);
    }
  });
});

// ---------------------------------------------------------------------------
// Messages from the offscreen document
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== 'background') return;

  if (message.type === 'analysis') {
    const cur = current;
    if (!cur || !cur.alive || message.sessionId !== cur.sessionId) return;
    if (cur.phase === 'blocked' || cur.phase === 'error') return;

    const snap = message.snapshot || {};
    cur.hasSignal = Boolean(snap.signal);
    cur.usableFrames = snap.usableFrames || 0;
    cur.analyzedSeconds = snap.analyzedSeconds || 0;
    if (snap.tuning) cur.tuning = snap.tuning;
    if (snap.bpm && Number.isFinite(Number(snap.bpm.bpm))) cur.bpm = snap.bpm;

    if (snap.key) {
      cur.key = snap.key;
      cur.candidates = snap.candidates || [];
      cur.chroma = snap.chroma || null;
      cur.stale = false;
      persistCurrent(false).catch(() => {});
    } else if (!cur.key) {
      cur.candidates = [];
      cur.chroma = snap.chroma || null;
    }

    if (cur.phase === 'starting') {
      cur.phase = 'listening';
    } else if (cur.phase === 'waiting' && (snap.signal || snap.key)) {
      cur.phase = 'listening';
      cur.startedAt = Date.now();
    }
    persistLastVerified(false).catch(() => {});
    broadcast();
    return;
  }

  if (message.type === 'capture-ended') {
    const cur = current;
    if (!cur || !cur.alive || message.sessionId !== cur.sessionId) return;
    // If the popup just closed, the session is being torn down on purpose.
    if (attachedPortCount() === 0) return;
    const gen = cur.sessionId;
    stopOffscreen().catch(() => {});
    failCurrent(
      gen,
      'Захват звука остановился',
      'Похоже, вкладка перезагрузилась или захват звука был прерван. Нажмите «Повторить», чтобы послушать снова.',
      '',
    );
  }
});

// Whenever the service worker starts fresh, no popup is connected yet, so
// any offscreen document left over from a previous worker is stale.
opChain = stopOffscreen().catch(() => {});
