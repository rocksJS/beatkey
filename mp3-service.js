/*
 * BeatKey MP3 download helpers (Y2Mate-backed).
 *
 * The extension talks to the public Y2Mate converter (https://y2-mate.sc/):
 *   1. fetch the home page and read its short-lived init token;
 *   2. POST-less init request -> signed convert URL;
 *   3. follow redirect hops -> progress + download URLs;
 *   4. poll the progress URL until progress == 3;
 *   5. hand the final MP3 URL to chrome.downloads.
 *
 * Pure functions live here so both the service worker and the test-suite can
 * use them. Only YouTube watch/shorts/live/music links are supported.
 */

export const Y2MATE_HOME = 'https://y2-mate.sc/';
export const Y2MATE_INIT = 'https://eta.etacloud.org/api/v1/init';
export const Y2MATE_TAB_PREFIX = 'https://y2mate.gs/#';

/**
 * Only YouTube watch/shorts/live/music links are supported. Returns a
 * canonical https watch URL or '' when the link is not a YouTube video.
 */
export function normalizeYouTubeUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    return isValidVideoId(id) ? `https://www.youtube.com/watch?v=${id}` : '';
  }
  if (host !== 'youtube.com' && host !== 'music.youtube.com' && host !== 'youtube-nocookie.com') return '';

  const v = url.searchParams.get('v');
  if (url.pathname === '/watch' && isValidVideoId(v)) return `https://www.youtube.com/watch?v=${v}`;

  const parts = url.pathname.split('/').filter(Boolean);
  if ((parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'embed') && isValidVideoId(parts[1])) {
    return `https://www.youtube.com/watch?v=${parts[1]}`;
  }
  return '';
}

function isValidVideoId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
}

export function isYouTubeUrl(raw) {
  return normalizeYouTubeUrl(raw) !== '';
}

/** Extracts the 11-character video id from any supported YouTube URL. */
export function extractYouTubeId(raw) {
  const normalized = normalizeYouTubeUrl(raw);
  if (!normalized) return '';
  try {
    return new URL(normalized).searchParams.get('v') || '';
  } catch {
    return '';
  }
}

/** Canonical bookmarklet-style link that opens Y2Mate with the video prefilled. */
export function y2mateTabUrl(videoId) {
  return isValidVideoId(videoId) ? `${Y2MATE_TAB_PREFIX}${videoId}/mp3` : '';
}

/** Builds the fallback link from any YouTube URL (watch, youtu.be, shorts...). */
export function y2mateTabUrlForVideo(rawUrl) {
  const id = extractYouTubeId(rawUrl);
  return id ? y2mateTabUrl(id) : '';
}

// ---------------------------------------------------------------------------
// Filenames
// ---------------------------------------------------------------------------

const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Produces a safe relative filename for chrome.downloads. Strips path
 * separators, control characters and Windows-reserved names, collapses
 * whitespace and keeps the name under 130 characters.
 */
export function sanitizeFilename(rawName, fallback = 'BeatKey') {
  let name = String(rawName || '').replace(INVALID_FILENAME_CHARS, ' ').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!name) name = fallback;
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  if (name.length > 130) name = name.slice(0, 130).trim();
  if (!/\.mp3$/i.test(name)) name = `${name}.mp3`;
  return name;
}

/**
 * Builds "Video title [E minor, 9A, 128 BPM].mp3" when a key and/or BPM are
 * known. Missing pieces are omitted, e.g. "Video [128 BPM].mp3".
 */
export function buildMp3Filename(title, key, serviceFilename, bpm) {
  const cleanTitle = String(title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  if (!cleanTitle) return sanitizeFilename(serviceFilename || 'BeatKey');
  const parts = [];
  if (key && key.nameAscii) {
    parts.push(key.nameAscii);
    if (key.camelot) parts.push(key.camelot);
  }
  const bpmNumber = Number(bpm);
  if (Number.isFinite(bpmNumber) && bpmNumber > 0) parts.push(`${Math.round(bpmNumber)} BPM`);
  const suffix = parts.length ? ` [${parts.join(', ')}]` : '';
  const base = cleanTitle.replace(/\.(mp3|m4a|webm|mp4)$/i, '');
  return sanitizeFilename(`${base}${suffix}`);
}

// ---------------------------------------------------------------------------
// Y2Mate protocol
// ---------------------------------------------------------------------------

/** Reads `var token={"signature":"…","expires":…};` from the Y2Mate home page. */
export function parseY2MateToken(html) {
  const match = /var\s+token\s*=\s*(\{[^}]*\})\s*;?/.exec(String(html || ''));
  if (!match) return null;
  try {
    const token = JSON.parse(match[1]);
    if (typeof token?.signature !== 'string' || !token.signature) return null;
    if (!Number.isFinite(Number(token?.expires))) return null;
    return { signature: token.signature, expires: Number(token.expires) };
  } catch {
    return null;
  }
}

export function buildY2MateInitUrl(timestamp = Date.now()) {
  return `${Y2MATE_INIT}?_=${timestamp}`;
}

function appendQuery(url, query) {
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

export function buildY2MateConvertUrl(convertUrl, videoId, timestamp = Date.now()) {
  if (!convertUrl || !isValidVideoId(videoId)) return '';
  return appendQuery(String(convertUrl), `v=${videoId}&f=mp3&_=${timestamp}`);
}

export function buildY2MateProgressUrl(progressUrl, timestamp = Date.now()) {
  if (!progressUrl) return '';
  return appendQuery(String(progressUrl), `_=${timestamp}`);
}

export function buildY2MateFinalUrl(downloadUrl, videoId) {
  if (!downloadUrl || !isValidVideoId(videoId)) return '';
  return appendQuery(String(downloadUrl), `v=${videoId}&f=mp3&r=y2-mate.sc`);
}

const isHttpUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

/**
 * Validates one step of the Y2Mate protocol.
 * @param {any} data parsed JSON response
 * @param {'init'|'convert'|'progress'} stage
 */
export function interpretY2MateResponse(data, stage) {
  if (!data || typeof data !== 'object') {
    return { ok: false, code: 'bad_response', message: 'Y2Mate вернул неожиданный ответ. Попробуйте позже.' };
  }
  if (Number(data.error) > 0) {
    const code = Number(data.error);
    return { ok: false, code: `y2mate_${code}`, message: describeY2MateError(code) };
  }

  if (stage === 'init') {
    if (!isHttpUrl(data.convertURL)) {
      return { ok: false, code: 'bad_response', message: 'Y2Mate не выдал ссылку на конвертацию. Попробуйте позже.' };
    }
    return { ok: true, convertUrl: data.convertURL };
  }

  if (stage === 'convert') {
    if (isHttpUrl(data.redirectURL) && !isHttpUrl(data.downloadURL) && Number(data.redirect) === 1) {
      return { ok: true, redirectUrl: data.redirectURL };
    }
    if (isHttpUrl(data.redirectURL) && !isHttpUrl(data.progressURL) && !isHttpUrl(data.downloadURL)) {
      return { ok: true, redirectUrl: data.redirectURL };
    }
    if (!isHttpUrl(data.progressURL) || !isHttpUrl(data.downloadURL)) {
      return { ok: false, code: 'bad_response', message: 'Y2Mate не смог подготовить файл. Попробуйте ещё раз.' };
    }
    return {
      ok: true,
      progressUrl: data.progressURL,
      downloadUrl: data.downloadURL,
      title: typeof data.title === 'string' ? data.title : '',
    };
  }

  if (stage === 'progress') {
    const progress = Number(data.progress);
    if (!Number.isFinite(progress) || progress < 0) {
      return { ok: false, code: 'bad_response', message: 'Y2Mate вернул непонятный статус конвертации.' };
    }
    return { ok: true, progress, title: typeof data.title === 'string' ? data.title : '' };
  }

  return { ok: false, code: 'bad_stage', message: 'Внутренняя ошибка MP3-загрузки.' };
}

export function describeY2MateError(code) {
  const n = Number(code);
  if (n === 403) return 'Y2Mate отклонил запрос (403). Попробуйте ещё раз или откройте Y2Mate вручную.';
  if (n === 429) return 'Y2Mate ограничил частоту запросов. Попробуйте через минуту.';
  if (n === 502 || n === 503) return 'Y2Mate временно недоступен. Попробуйте позже.';
  return `Y2Mate не смог обработать это видео (код ${n}). Попробуйте ещё раз или откройте Y2Mate вручную.`;
}

export function describeHttpError(status) {
  const code = Number(status);
  if (code === 403) return 'Y2Mate отклонил запрос (403). Попробуйте ещё раз или откройте Y2Mate вручную.';
  if (code === 429) return 'Y2Mate ограничил частоту запросов. Попробуйте через минуту.';
  if (code >= 500) return 'Y2Mate временно недоступен. Попробуйте позже.';
  return `Y2Mate ответил ошибкой (HTTP ${code}). Попробуйте ещё раз.`;
}

export function describeNetworkError(error) {
  const name = String(error?.name || '');
  if (name === 'AbortError') return 'Y2Mate не ответил вовремя. Попробуйте ещё раз.';
  return 'Не удалось связаться с Y2Mate. Проверьте подключение к интернету и попробуйте ещё раз.';
}

/** Friendly progress captions for Y2Mate progress values 0..3. */
export function progressMessage(progress) {
  const p = Number(progress);
  if (p <= 0) return 'Y2Mate проверяет видео…';
  if (p === 1) return 'Y2Mate извлекает аудио…';
  if (p === 2) return 'Y2Mate конвертирует в MP3…';
  return 'Y2Mate готовит файл к скачиванию…';
}
