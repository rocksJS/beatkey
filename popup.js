/*
 * BeatKey popup UI.
 *
 * Opens a port to the service worker, asks it to start (or attach to) the
 * analysis session for the active tab and renders live snapshots. The capture
 * itself lives in the offscreen document; closing the popup closes the port,
 * which makes the worker stop the capture.
 */

import { DIATONIC_MAJOR, DIATONIC_MINOR, NOTE_NAMES } from './key-detector.js';
import {
  MP3_CONFIG_KEY,
  DEFAULT_MP3_CONFIG,
  normalizeEndpoint,
  originPatternFor,
  isLocalEndpoint,
  normalizeYouTubeUrl,
} from './mp3-service.js';

const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'),
  status: $('status'),
  statusText: $('statusText'),
  favicon: $('favicon'),
  faviconFallback: $('faviconFallback'),
  trackTitle: $('trackTitle'),
  trackHost: $('trackHost'),
  trackState: $('trackState'),
  resultCard: $('resultCard'),
  resultEyebrow: $('resultEyebrow'),
  copyBtn: $('copyBtn'),
  copyLabel: $('copyLabel'),
  keyRow: $('keyRow'),
  keyNote: $('keyNote'),
  keyMode: $('keyMode'),
  keyName: $('keyName'),
  keyRussian: $('keyRussian'),
  keyBadge: $('keyBadge'),
  keyCamelot: $('keyCamelot'),
  confidenceRow: $('confidenceRow'),
  confidenceValue: $('confidenceValue'),
  confidenceTrack: $('confidenceTrack'),
  confidenceBar: $('confidenceBar'),
  listening: $('listening'),
  listeningTitle: $('listeningTitle'),
  listeningSub: $('listeningSub'),
  elapsed: $('elapsed'),
  lastTrack: $('lastTrack'),
  lastTrackName: $('lastTrackName'),
  message: $('message'),
  messageIcon: $('messageIcon'),
  messageTitle: $('messageTitle'),
  messageText: $('messageText'),
  retryBtn: $('retryBtn'),
  errorDetails: $('errorDetails'),
  errorDetail: $('errorDetail'),
  chromaCard: $('chromaCard'),
  chromaBars: $('chromaBars'),
  tuningLabel: $('tuningLabel'),
  altsCard: $('altsCard'),
  altsList: $('altsList'),
  resetBtn: $('resetBtn'),
  mp3Btn: $('mp3Btn'),
  mp3BtnLabel: $('mp3BtnLabel'),
  mp3SettingsBtn: $('mp3SettingsBtn'),
  mp3Settings: $('mp3Settings'),
  mp3Endpoint: $('mp3Endpoint'),
  mp3Bitrate: $('mp3Bitrate'),
  mp3SaveBtn: $('mp3SaveBtn'),
  mp3SettingsHint: $('mp3SettingsHint'),
  mp3Toast: $('mp3Toast'),
  mp3ToastText: $('mp3ToastText'),
};

// ---------------------------------------------------------------------------
// Static SVG icons (trusted, bundled strings — never use them for page data)
// ---------------------------------------------------------------------------

const svgOpen = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
const MESSAGE_ICONS = {
  ad: `${svgOpen}<rect x="3" y="5" width="18" height="14" rx="3" /><path d="M10 9.3v5.4l4.4-2.7L10 9.3Z" fill="currentColor" stroke="none" /></svg>`,
  error: `${svgOpen}<path d="M12 3.7 21 19.6H3L12 3.7Z" /><path d="M12 9.4v4.8" /><circle cx="12" cy="16.6" r=".9" fill="currentColor" stroke="none" /></svg>`,
  inactive: `${svgOpen}<rect x="3" y="5" width="18" height="14" rx="3" /><rect x="11.5" y="10" width="6.5" height="5" rx="1.4" fill="currentColor" stroke="none" /></svg>`,
  info: `${svgOpen}<circle cx="12" cy="12" r="9" /><path d="M12 11v5.2" /><circle cx="12" cy="7.9" r=".9" fill="currentColor" stroke="none" /></svg>`,
};

// ---------------------------------------------------------------------------
// Build repeating DOM once
// ---------------------------------------------------------------------------

const chromaCols = [];
function buildChroma() {
  for (let pc = 0; pc < 12; pc += 1) {
    const col = document.createElement('div');
    col.className = 'chroma-col';
    const track = document.createElement('div');
    track.className = 'chroma-track';
    const bar = document.createElement('div');
    bar.className = 'chroma-bar';
    track.append(bar);
    const note = document.createElement('span');
    note.className = 'chroma-note';
    note.textContent = NOTE_NAMES[pc];
    col.append(track, note);
    els.chromaBars.append(col);
    chromaCols.push({ col, bar });
  }
}

const altRows = [];
function buildAlts() {
  for (let i = 0; i < 2; i += 1) {
    const row = document.createElement('div');
    row.className = 'alt-row';
    const main = document.createElement('div');
    main.className = 'alt-main';
    const name = document.createElement('span');
    name.className = 'alt-name';
    const code = document.createElement('span');
    code.className = 'alt-code';
    main.append(name, code);
    const meter = document.createElement('div');
    meter.className = 'alt-meter';
    const fill = document.createElement('span');
    fill.className = 'alt-fill';
    meter.append(fill);
    const prob = document.createElement('span');
    prob.className = 'alt-prob';
    row.append(main, meter, prob);
    els.altsList.append(row);
    altRows.push({ row, name, code, fill, prob });
  }
}

buildChroma();
buildAlts();

// ---------------------------------------------------------------------------
// Popup <-> background port
// ---------------------------------------------------------------------------

let port = null;
let reconnectTimer = null;
let closing = false;
let tabId = null;
let localTab = null;
let state = null;
let inactive = false;
let connectionError = null;
let lastVerifiedCache = null;
let displayedKey = null;
let lastKeySignature = '';
let lastFaviconUrl = null;
let copyResetTimer = null;
let resetUnlockTimer = null;
let timerStart = null;
let pseudoStartedAt = Date.now();
let tickTimer = null;
let mp3State = { status: 'idle' };
let mp3Config = { ...DEFAULT_MP3_CONFIG };
let mp3HintTimer = null;

function send(message) {
  if (!port) return;
  try {
    port.postMessage(message);
  } catch {
    // The reconnect handler will restore the port.
  }
}

function scheduleReconnect() {
  if (closing || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (closing) return;
    connectPort();
    if (tabId != null) send({ type: 'start', tabId });
  }, 180);
}

function connectPort() {
  if (closing) return;
  try {
    port = chrome.runtime.connect({ name: 'popup' });
  } catch {
    port = null;
    scheduleReconnect();
    return;
  }

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'state') {
      const incoming = message.state;
      if (!incoming) return;
      if (incoming.mp3) {
        mp3State = incoming.mp3;
        if (incoming.phase === 'idle') {
          renderMp3();
          return;
        }
      }
      if (incoming.lastVerified) lastVerifiedCache = incoming.lastVerified;
      if (incoming.phase === 'idle') {
        state = incoming;
        inactive = false;
        connectionError = null;
        render();
        return;
      }
      if (incoming.tabId !== tabId) return; // stale update from another tab
      state = incoming;
      inactive = false;
      connectionError = null;
      render();
    } else if (message.type === 'inactive') {
      inactive = true;
      render();
    }
  });

  port.onDisconnect.addListener(() => {
    port = null;
    if (closing) return;
    scheduleReconnect();
  });

  if (tabId != null) send({ type: 'start', tabId });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') return 'Локальный файл';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'вкладка';
    const host = parsed.hostname.replace(/^www\./, '');
    if (host === 'music.youtube.com') return 'YouTube Music';
    if (host === 'youtube.com' || host === 'm.youtube.com') return 'YouTube';
    return host || 'вкладка';
  } catch {
    return 'вкладка';
  }
}

function trackStateLabel(st) {
  if (!st) return 'звук вкладки';
  if (st.phase === 'blocked' || st.media?.isAd) return 'вставка';
  if (st.phase === 'error') return 'нет доступа';
  if (st.phase === 'waiting') return 'ждём звук';
  if (st.tabMuted) return 'звук выключен';
  if (st.media?.paused) return 'на паузе';
  if (st.media?.hasMedia && st.media.playing) return st.media.muted ? 'звук выключен' : 'воспроизводится';
  if (st.hasSignal) return 'звук идёт';
  return 'звук вкладки';
}

function updateFavicon(url) {
  url = url || '';
  if (url === lastFaviconUrl) return;
  lastFaviconUrl = url;
  els.favicon.onload = null;
  els.favicon.onerror = null;
  if (!url) {
    els.favicon.hidden = true;
    els.favicon.removeAttribute('src');
    els.faviconFallback.hidden = false;
    return;
  }
  els.favicon.hidden = true;
  els.faviconFallback.hidden = false;
  const target = url;
  els.favicon.onload = () => {
    if (lastFaviconUrl !== target) return;
    els.favicon.hidden = false;
    els.faviconFallback.hidden = true;
  };
  els.favicon.onerror = () => {
    if (lastFaviconUrl !== target) return;
    els.favicon.hidden = true;
    els.faviconFallback.hidden = false;
  };
  els.favicon.src = url;
}

function updateTrackView(page, st, isInactive) {
  const p = page || localTab || { title: 'Текущая вкладка', host: '', favIconUrl: '' };
  const title = p.title || 'Без названия';
  els.trackTitle.textContent = title;
  els.trackTitle.title = title;
  els.trackHost.textContent = p.host || hostFromUrl(p.url);
  els.trackState.textContent = isInactive ? 'не активно' : trackStateLabel(st);
  updateFavicon(p.favIconUrl || '');
}

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function updateTimerDisplay() {
  if (els.listening.hidden) return;
  const started = timerStart || Date.now();
  els.elapsed.textContent = formatClock((Date.now() - started) / 1000);
}

// The first couple of seconds of a loop can point at a neighbouring key
// (often the IV or the relative major/minor). Only mark a result as "ready"
// once enough overlapping windows have been heard and the estimate is firm.
const READY_MIN_FRAMES = 8;
const READY_MIN_CONFIDENCE = 0.76;

function isReady(st) {
  return Boolean(
    st &&
      st.key &&
      !st.stale &&
      st.usableFrames >= READY_MIN_FRAMES &&
      st.key.confidence >= READY_MIN_CONFIDENCE,
  );
}

function getStatus(st) {
  if (inactive) return { text: 'Не активно', tone: 'idle' };
  if (!st) return { text: 'Подключаюсь', tone: 'live' };
  if (st.phase === 'error') return { text: 'Ошибка', tone: 'error' };
  if (st.phase === 'blocked') return { text: 'Вставка', tone: 'warn' };
  if (st.phase === 'waiting') return { text: 'Ждём звук', tone: 'live' };
  if (st.phase === 'starting') return { text: st.stale ? 'Уточняю' : 'Подключаюсь', tone: 'live' };
  if (!st.key) return { text: 'Слушаю', tone: 'live' };
  if (isReady(st)) return { text: 'Готово', tone: 'ok' };
  return { text: 'Уточняю', tone: 'live' };
}

function resetCopyButton() {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
  els.copyBtn.classList.remove('is-copied');
  els.copyLabel.textContent = 'Копировать';
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderChroma(st, key) {
  const chroma = Array.isArray(st.chroma) && st.chroma.length === 12 ? st.chroma : null;
  if (!key || !chroma) {
    els.chromaCard.hidden = true;
    for (const { col, bar } of chromaCols) {
      col.classList.remove('is-scale', 'is-tonic');
      bar.style.height = '5%';
    }
    return;
  }

  els.chromaCard.hidden = false;
  const intervals = key.mode === 'major' ? DIATONIC_MAJOR : DIATONIC_MINOR;
  const scale = new Set(intervals.map((i) => (key.tonic + i) % 12));

  const ranked = chroma
    .map((value, pc) => ({ pc, value: Number(value) || 0 }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 3)
    .map((entry) => NOTE_NAMES[entry.pc]);
  els.chromaBars.setAttribute('aria-label', `Спектр нот, сильнее всего звучат: ${ranked.join(', ')}`);

  for (let pc = 0; pc < 12; pc += 1) {
    const { col, bar } = chromaCols[pc];
    const value = Math.max(0, Math.min(1, Number(chroma[pc]) || 0));
    bar.style.height = `${Math.max(4, Math.round(value * 100))}%`;
    col.classList.toggle('is-tonic', pc === key.tonic);
    col.classList.toggle('is-scale', pc !== key.tonic && scale.has(pc));
  }

  const tuning = st.tuning;
  if (tuning && Number.isFinite(tuning.a4)) {
    const cents = Number.isFinite(tuning.cents) ? tuning.cents : 0;
    if (Math.abs(cents) < 2) {
      els.tuningLabel.textContent = 'A4 = 440.0 Гц';
      els.tuningLabel.title = 'Строй записи близок к стандартному (ля первой октавы ≈ 440 Гц)';
    } else {
      const sign = cents > 0 ? '+' : '−';
      els.tuningLabel.textContent = `A4 = ${tuning.a4.toFixed(1)} Гц (${sign}${Math.abs(Math.round(cents))}¢)`;
      els.tuningLabel.title = `Строй записи отличается от 440 Гц примерно на ${sign}${Math.abs(cents).toFixed(1)} цента`;
    }
  } else {
    els.tuningLabel.textContent = 'A4 = 440.0 Гц';
    els.tuningLabel.title = '';
  }
}

function formatProbability(p) {
  const percent = Math.max(0, Math.min(1, Number(p) || 0)) * 100;
  if (percent >= 9.5) return `${Math.round(percent)}%`;
  if (percent >= 1) return `${Math.round(percent)}%`;
  if (percent > 0) return `${percent.toFixed(1)}%`;
  return '0%';
}

function renderAlternatives(st, key) {
  if (!key || !Array.isArray(st.candidates) || st.candidates.length === 0) {
    els.altsCard.hidden = true;
    return;
  }
  const alternatives = st.candidates
    .filter((c) => c && !(c.tonic === key.tonic && c.mode === key.mode))
    .slice(0, altRows.length);

  if (alternatives.length === 0) {
    els.altsCard.hidden = true;
    return;
  }

  els.altsCard.hidden = false;
  altRows.forEach((rowEls, index) => {
    const alt = alternatives[index];
    if (!alt) {
      rowEls.row.hidden = true;
      return;
    }
    rowEls.row.hidden = false;
    rowEls.name.textContent = alt.name || '';
    rowEls.code.textContent = alt.camelot || '';
    const percent = Math.max(0, Math.min(1, Number(alt.probability) || 0)) * 100;
    rowEls.prob.textContent = formatProbability(alt.probability);
    rowEls.fill.style.width = `${Math.max(3, Math.min(100, percent))}%`;
  });
}

function listeningCopy(st, hasKey, stale, hasPrevious) {
  if (st.phase === 'waiting') {
    return {
      title: 'Ждём звук…',
      sub: hasPrevious
        ? 'Прошлый результат сохранён. Включите видео или файл.'
        : 'Откройте вкладку с видео или файлом.',
    };
  }
  if (hasKey) {
    if (stale) {
      return {
        title: 'Уточняю по живому звуку',
        sub: st.hasSignal ? 'Результат обновится через пару секунд' : 'Показываю сохранённый результат для этого видео',
      };
    }
    if (isReady(st)) {
      return { title: 'Продолжаю слушать', sub: 'Результат уточняется по ходу трека' };
    }
    return { title: 'Собираю больше данных', sub: 'Ещё пара секунд — и уверенность вырастет' };
  }

  const elapsed = (Date.now() - (st.startedAt || Date.now())) / 1000;
  if (st.phase === 'starting') {
    return { title: 'Подключаюсь к вкладке…', sub: 'Настраиваю захват звука' };
  }
  if (st.hasSignal) {
    return {
      title: 'Слушаю вкладку…',
      sub: st.usableFrames <= 1 ? 'Выделяю первые ноты…' : 'Складываю ноты и аккорды…',
    };
  }
  if (st.tabMuted || st.media?.muted) {
    return { title: 'Звук выключен', sub: 'Включите звук на вкладке.' };
  }
  if (st.media?.paused) {
    return { title: 'Видео на паузе', sub: 'Нажмите Play — начну слушать.' };
  }
  if (st.media?.hasMedia && !st.media.playing) {
    return { title: 'Жду воспроизведение', sub: 'Включите видео — я слушаю вкладку.' };
  }
  if (elapsed > 2.2) {
    return { title: 'Ждём звук…', sub: 'Включите видео или музыку на вкладке.' };
  }
  return { title: 'Слушаю вкладку…', sub: 'Первые ноты уже обрабатываются' };
}

function renderActive(st) {
  const liveKey = st.key || null;
  const previous = !liveKey ? st.lastVerified || lastVerifiedCache : null;
  const prev = previous && previous.key ? previous : null;
  const isPrevious = Boolean(prev);
  const key = liveKey || (prev ? prev.key : null);
  const keyData = isPrevious ? prev : st;
  const hasKey = Boolean(key);
  const stale = Boolean(liveKey && st.stale);
  const status = getStatus(st);
  const startedAt = st.startedAt || Date.now();
  displayedKey = key || null;

  els.app.dataset.phase = st.phase || 'listening';
  els.app.classList.toggle('has-key', hasKey);
  els.status.dataset.tone = status.tone;
  els.statusText.textContent = status.text;
  els.resultCard.dataset.kind = '';
  els.resultCard.classList.toggle('is-stale', stale || isPrevious);

  // Reset notice-related nodes.
  els.message.hidden = true;
  els.copyBtn.hidden = !hasKey;
  els.keyRow.hidden = false;
  els.listening.hidden = false;
  els.lastTrack.hidden = !isPrevious;

  if (hasKey) {
    els.keyNote.textContent = NOTE_NAMES[key.tonic] || key.name;
    els.keyMode.textContent = key.mode || '';
    els.keyRussian.textContent = key.russian || '';
    els.keyCamelot.textContent = key.camelot || '';
    els.keyBadge.hidden = false;

    const confidence = Math.max(0, Math.min(1, Number(key.confidence) || 0));
    const percent = Math.round(confidence * 100);
    els.confidenceRow.hidden = false;
    els.confidenceValue.textContent = `${percent}%`;
    els.confidenceBar.style.width = `${percent}%`;
    els.confidenceRow.dataset.level = percent >= 70 ? 'high' : percent >= 48 ? 'mid' : 'low';
    els.confidenceTrack.setAttribute('aria-valuenow', String(percent));

    if (isPrevious) els.resultEyebrow.textContent = 'ПРОШЛЫЙ ПРОВЕРЕННЫЙ РЕЗУЛЬТАТ';
    else if (stale) els.resultEyebrow.textContent = 'ТОНАЛЬНОСТЬ · УТОЧНЯЮ';
    else if (!isReady(st)) els.resultEyebrow.textContent = 'ТОНАЛЬНОСТЬ · ПРЕДВАРИТЕЛЬНО';
    else els.resultEyebrow.textContent = 'ТОНАЛЬНОСТЬ';

    const signature = `${key.tonic}:${key.mode}:${isPrevious ? 'prev' : 'live'}`;
    if (signature !== lastKeySignature) {
      lastKeySignature = signature;
      resetCopyButton();
      els.keyName.classList.remove('key-pop');
      // Restart the entrance animation only when the key actually changes.
      void els.keyName.offsetWidth;
      els.keyName.classList.add('key-pop');
    }
    const copyTitle = `${key.nameAscii || key.name} (${key.camelot})`;
    els.copyBtn.title = `Скопировать: ${copyTitle}`;

    if (isPrevious) {
      const savedPage = prev.page || {};
      const name = savedPage.title || hostFromUrl(savedPage.url || '') || 'Без названия';
      els.lastTrackName.textContent = name;
      els.lastTrackName.title = savedPage.host ? `${name} · ${savedPage.host}` : name;
    } else {
      els.lastTrackName.textContent = '';
      els.lastTrackName.removeAttribute('title');
    }
  } else {
    els.keyNote.textContent = '—';
    els.keyMode.textContent = '';
    els.keyRussian.textContent =
      st.phase === 'starting'
        ? 'Подключаюсь к вкладке…'
        : st.phase === 'waiting'
          ? 'Ждём звук…'
          : 'Слушаю вкладку…';
    els.keyBadge.hidden = true;
    els.confidenceRow.hidden = true;
    els.resultEyebrow.textContent = 'ОПРЕДЕЛЯЮ ТОНАЛЬНОСТЬ';
    els.lastTrackName.textContent = '';
    els.lastTrackName.removeAttribute('title');
    if (lastKeySignature) {
      lastKeySignature = '';
      resetCopyButton();
    }
    els.keyName.classList.remove('key-pop');
  }

  const copy = listeningCopy(st, Boolean(liveKey), stale, isPrevious);
  els.listeningTitle.textContent = copy.title;
  els.listeningSub.textContent = copy.sub;
  els.listening.classList.toggle('is-compact', Boolean(liveKey));
  const quiet = liveKey ? !st.hasSignal : st.phase === 'starting' || !st.hasSignal;
  els.listening.classList.toggle('is-quiet', quiet);

  timerStart = startedAt;
  updateTimerDisplay();

  // The previous track's chroma/alternatives are not shown: the spectrum and
  // alternatives belong to the page currently being listened to.
  renderChroma(keyData, liveKey);
  renderAlternatives(keyData, liveKey);

  els.resetBtn.disabled = st.phase === 'waiting' || (!hasKey && st.phase === 'starting');
}

function renderNotice({ statusText, tone, kind, icon, title, text, retryLabel, detail, eyebrow, resetDisabled = true }) {
  els.app.classList.remove('has-key');
  els.app.dataset.phase = kind;
  els.status.dataset.tone = tone;
  els.statusText.textContent = statusText;

  els.resultEyebrow.textContent = eyebrow || 'ТОНАЛЬНОСТЬ';
  els.resultCard.dataset.kind = kind;
  els.resultCard.classList.remove('is-stale');
  els.copyBtn.hidden = true;
  displayedKey = null;

  els.keyRow.hidden = true;
  els.confidenceRow.hidden = true;
  els.listening.hidden = true;
  els.lastTrack.hidden = true;
  els.chromaCard.hidden = true;
  els.altsCard.hidden = true;

  els.message.hidden = false;
  els.messageIcon.innerHTML = MESSAGE_ICONS[icon] || MESSAGE_ICONS.info;
  els.messageTitle.textContent = title;
  els.messageText.textContent = text;
  els.retryBtn.hidden = !retryLabel;
  if (retryLabel) els.retryBtn.textContent = retryLabel;

  const detailText = detail || '';
  els.errorDetails.hidden = !detailText;
  els.errorDetail.textContent = detailText;
  if (!detailText) els.errorDetails.open = false;

  els.resetBtn.disabled = resetDisabled;
  if (lastKeySignature) {
    lastKeySignature = '';
    resetCopyButton();
  }
  els.keyName.classList.remove('key-pop');
}

// ---------------------------------------------------------------------------
// MP3 download UI
// ---------------------------------------------------------------------------

function renderMp3() {
  const status = mp3State.status || 'idle';
  const busy = status === 'requesting' || status === 'downloading';
  els.mp3Btn.disabled = busy;
  els.mp3Btn.classList.toggle('is-busy', busy);
  els.mp3BtnLabel.textContent = busy ? (status === 'requesting' ? 'Готовлю…' : 'Скачиваю…') : 'Скачать MP3';

  if (status === 'idle' || !mp3State.message) {
    els.mp3Toast.hidden = true;
    els.mp3ToastText.textContent = '';
    return;
  }
  const tone = status === 'error' ? 'error' : status === 'done' ? 'ok' : 'info';
  els.mp3Toast.hidden = false;
  els.mp3Toast.dataset.tone = tone;
  els.mp3ToastText.textContent = mp3State.message;
}

function setLocalMp3(state) {
  mp3State = state;
  renderMp3();
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fall back to execCommand below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

async function loadMp3ConfigFromStorage() {
  try {
    const stored = await chrome.storage.local.get(MP3_CONFIG_KEY);
    mp3Config = { ...DEFAULT_MP3_CONFIG, ...(stored?.[MP3_CONFIG_KEY] || {}) };
  } catch {
    mp3Config = { ...DEFAULT_MP3_CONFIG };
  }
  els.mp3Endpoint.value = mp3Config.endpoint || '';
  const bitrate = String(mp3Config.bitrate || DEFAULT_MP3_CONFIG.bitrate);
  if (Array.from(els.mp3Bitrate.options).some((option) => option.value === bitrate)) {
    els.mp3Bitrate.value = bitrate;
  }
}

function showMp3SettingsHint(text, tone = 'ok') {
  els.mp3SettingsHint.hidden = false;
  els.mp3SettingsHint.dataset.tone = tone;
  els.mp3SettingsHint.textContent = text;
  if (mp3HintTimer) clearTimeout(mp3HintTimer);
  mp3HintTimer = setTimeout(() => {
    mp3HintTimer = null;
    els.mp3SettingsHint.hidden = true;
  }, 4500);
}

function render() {
  renderMp3();
  const st =
    !inactive && state && state.tabId === tabId && state.phase !== 'idle' ? state : null;

  if (inactive) {
    updateTrackView(localTab, null, true);
    renderNotice({
      statusText: 'Не активно',
      tone: 'idle',
      kind: 'inactive',
      icon: 'inactive',
      eyebrow: 'СОСТОЯНИЕ',
      title: 'BeatKey слушает другую вкладку',
      text: 'Звук анализируется только в одной вкладке за раз. Верните анализ на эту вкладку.',
      retryLabel: 'Слушать эту вкладку',
    });
    return;
  }

  if (st && st.phase === 'error') {
    updateTrackView(st.page, st, false);
    renderNotice({
      statusText: 'Ошибка',
      tone: 'error',
      kind: 'error',
      icon: 'error',
      title: st.error?.title || 'Не удалось послушать вкладку',
      text: st.error?.message || 'Попробуйте ещё раз.',
      retryLabel: 'Попробовать снова',
      detail: st.error?.detail || '',
    });
    return;
  }

  if (st && st.phase === 'blocked') {
    updateTrackView(st.page, st, false);
    renderNotice({
      statusText: 'Вставка',
      tone: 'warn',
      kind: 'ad',
      icon: 'ad',
      title: 'Идёт вставка',
      text: 'BeatKey поставил анализ на паузу. Как только начнётся видео, он продолжится автоматически.',
    });
    return;
  }

  if (connectionError) {
    updateTrackView(localTab, null, false);
    renderNotice({
      statusText: 'Ошибка',
      tone: 'error',
      kind: 'error',
      icon: 'error',
      title: connectionError.title,
      text: connectionError.text,
      detail: connectionError.detail || '',
    });
    return;
  }

  if (!st) {
    // Waiting for the first state snapshot from the service worker.
    if (!pseudoStartedAt) pseudoStartedAt = Date.now();
    const pseudo = {
      phase: 'starting',
      page: localTab,
      media: null,
      tabMuted: false,
      key: null,
      candidates: [],
      chroma: null,
      tuning: null,
      analyzedSeconds: 0,
      usableFrames: 0,
      hasSignal: false,
      stale: false,
      startedAt: pseudoStartedAt,
      lastVerified: lastVerifiedCache,
    };
    updateTrackView(localTab, null, false);
    renderActive(pseudo);
    return;
  }

  pseudoStartedAt = 0;
  updateTrackView(st.page, st, false);
  renderActive(st);
}

// ---------------------------------------------------------------------------
// User actions
// ---------------------------------------------------------------------------

els.copyBtn.addEventListener('click', async () => {
  const key = displayedKey;
  if (!key) return;
  const text = `${key.nameAscii || key.name} (${key.camelot})`;

  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    copied = false;
  }
  if (!copied) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      copied = document.execCommand('copy');
      area.remove();
    } catch {
      copied = false;
    }
  }
  if (copied) {
    els.copyLabel.textContent = 'Скопировано';
    els.copyBtn.classList.add('is-copied');
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      els.copyLabel.textContent = 'Копировать';
      els.copyBtn.classList.remove('is-copied');
    }, 1600);
  }
});

els.retryBtn.addEventListener('click', () => {
  if (tabId == null) return;
  if (inactive) {
    inactive = false;
    state = null;
    pseudoStartedAt = Date.now();
    render();
    send({ type: 'start', tabId });
  } else {
    send({ type: 'retry' });
  }
});

els.resetBtn.addEventListener('click', () => {
  if (tabId == null) return;
  els.resetBtn.disabled = true;
  send({ type: 'reset', tabId });
  if (resetUnlockTimer) clearTimeout(resetUnlockTimer);
  // If the worker is slow to answer, re-render from state a bit later.
  resetUnlockTimer = setTimeout(() => {
    resetUnlockTimer = null;
    render();
  }, 700);
});

els.mp3SettingsBtn.addEventListener('click', () => {
  const willOpen = els.mp3Settings.hidden;
  els.mp3Settings.hidden = !willOpen;
  els.mp3SettingsBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  if (willOpen) {
    els.mp3Endpoint.focus();
    els.mp3Endpoint.select();
    els.mp3Settings.scrollIntoView({ block: 'nearest' });
  }
});

els.mp3SaveBtn.addEventListener('click', async () => {
  const endpoint = normalizeEndpoint(els.mp3Endpoint.value);
  if (!endpoint) {
    showMp3SettingsHint('Укажите корректный http(s)-адрес сервиса', 'error');
    return;
  }
  const bitrate = els.mp3Bitrate.value || DEFAULT_MP3_CONFIG.bitrate;
  mp3Config = { endpoint, bitrate };
  try {
    await chrome.storage.local.set({ [MP3_CONFIG_KEY]: mp3Config });
  } catch {
    showMp3SettingsHint('Не удалось сохранить настройки', 'error');
    return;
  }
  els.mp3Endpoint.value = endpoint;
  showMp3SettingsHint('Сохранено', 'ok');
  if (mp3State.status === 'error' || mp3State.status === 'done') setLocalMp3({ status: 'idle' });
});

els.mp3Btn.addEventListener('click', async () => {
  if (mp3State.status === 'requesting' || mp3State.status === 'downloading') return;

  const st = !inactive && state && state.tabId === tabId ? state : null;
  const rawUrl = String(st?.page?.url || localTab?.url || '').trim();
  // Canonical watch link without playlist/theme/tracking parameters.
  const url = normalizeYouTubeUrl(rawUrl);
  const title = st?.page?.title || localTab?.title || '';
  if (!url) {
    setLocalMp3({
      status: 'error',
      message: 'Кнопка работает на YouTube: откройте видео и нажмите «Скачать MP3» ещё раз.',
    });
    return;
  }

  const endpoint = normalizeEndpoint(mp3Config.endpoint || els.mp3Endpoint.value);
  if (!endpoint) {
    const copiedNoEndpoint = await copyToClipboard(url);
    setLocalMp3({
      status: 'error',
      message: copiedNoEndpoint
        ? 'Ссылка скопирована, но не указан адрес MP3-сервиса. Откройте настройки (шестерёнка) и укажите сервер.'
        : 'Не указан адрес MP3-сервиса. Откройте настройки (шестерёнка) и укажите сервер.',
    });
    return;
  }

  // Remote services need a runtime host permission (must be requested from a
  // user gesture, i.e. right here in the click handler).
  if (!isLocalEndpoint(endpoint) && chrome.permissions) {
    try {
      const granted = await chrome.permissions.request({ origins: [originPatternFor(endpoint)] });
      if (!granted) {
        setLocalMp3({
          status: 'error',
          message: 'Без разрешения на доступ к домену сервиса скачивание невозможно.',
        });
        return;
      }
    } catch {
      // Fall through: the service worker will report a clear permission error.
    }
  }

  // 1. Copy the video link to the clipboard, 2. hand it to the service.
  const copied = await copyToClipboard(url);
  mp3State = {
    status: 'requesting',
    message: copied ? 'Ссылка скопирована. Отправляю её в сервис…' : 'Отправляю ссылку в сервис…',
  };
  renderMp3();

  const key = displayedKey
    ? {
        tonic: displayedKey.tonic,
        mode: displayedKey.mode,
        nameAscii: displayedKey.nameAscii,
        camelot: displayedKey.camelot,
      }
    : null;
  send({ type: 'mp3-download', url, title, key });
});

window.addEventListener('pagehide', () => {
  closing = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (tickTimer) clearInterval(tickTimer);
  if (copyResetTimer) clearTimeout(copyResetTimer);
  if (resetUnlockTimer) clearTimeout(resetUnlockTimer);
  if (mp3HintTimer) clearTimeout(mp3HintTimer);
  if (port) {
    try {
      port.disconnect();
    } catch {
      // already disconnected
    }
    port = null;
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function loadLastVerified() {
  try {
    const stored = await chrome.storage.local.get('beatkey.lastVerified');
    const entry = stored?.['beatkey.lastVerified'];
    if (entry && entry.key) lastVerifiedCache = entry;
  } catch {
    // Best-effort: the popup still works without the previous result.
  }
}

async function init() {
  await loadLastVerified();
  await loadMp3ConfigFromStorage();
  render();
  tickTimer = setInterval(updateTimerDisplay, 250);

  let tab = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs && tabs[0];
  } catch (error) {
    connectionError = {
      title: 'Не удалось открыть вкладку',
      text: 'Закройте окно BeatKey и нажмите на иконку расширения ещё раз.',
      detail: String(error?.message || error || ''),
    };
    render();
    return;
  }

  if (!tab || !Number.isInteger(tab.id)) {
    connectionError = {
      title: 'Вкладка не найдена',
      text: 'Откройте YouTube или другой сайт с видео и нажмите на иконку BeatKey ещё раз.',
      detail: '',
    };
    render();
    return;
  }

  tabId = tab.id;
  localTab = {
    title: tab.title || 'Текущая вкладка',
    url: tab.url || '',
    host: hostFromUrl(tab.url || ''),
    favIconUrl: tab.favIconUrl || '',
  };
  pseudoStartedAt = Date.now();
  render();
  connectPort();
}

init();
