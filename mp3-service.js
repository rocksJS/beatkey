/*
 * BeatKey MP3 service client helpers.
 *
 * Pure functions shared by the service worker and the test-suite.
 *
 * The extension talks to a cobalt-compatible JSON API:
 *
 *   POST <endpoint>
 *   Accept: application/json
 *   Content-Type: application/json
 *   { "url": "https://www.youtube.com/watch?v=...",
 *     "downloadMode": "audio", "audioFormat": "mp3", "audioBitrate": "320" }
 *
 * Response: { "status": "tunnel" | "redirect", "url": "...", "filename": "..." }
 *         | { "status": "error", "error": { "code": "..." } }
 *
 * The same contract is implemented by the bundled reference server
 * (tools/mp3-service.mjs), which wraps yt-dlp + ffmpeg locally.
 */

export const MP3_CONFIG_KEY = 'beatkey.mp3Config';
export const DEFAULT_MP3_CONFIG = Object.freeze({
  endpoint: 'http://127.0.0.1:8787/',
  bitrate: '320',
});
export const MP3_BITRATES = ['320', '256', '192', '128'];
export const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Validates and normalises a service endpoint. Returns '' when invalid. */
export function normalizeEndpoint(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (!url.hostname) return '';
    // Keep any path prefix the user configured (e.g. https://host/cobalt/).
    url.hash = '';
    let href = url.href;
    if (url.pathname === '' || url.pathname === '/') {
      if (!href.endsWith('/')) href += '/';
    }
    return href;
  } catch {
    return '';
  }
}

/** Chrome match pattern for the endpoint's origin (ports are not part of patterns). */
export function originPatternFor(endpoint) {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.hostname}/*`;
  } catch {
    return '';
  }
}

export function isLocalEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return LOCAL_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Only YouTube watch/shorts/live/music links are supported. Returns a
 * normalised https URL or '' when the link is not a YouTube video.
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

/** Request body for cobalt-compatible APIs (cobalt v10+ schema). */
export function buildAudioRequest(videoUrl, bitrate) {
  const normalized = normalizeYouTubeUrl(videoUrl);
  if (!normalized) throw new Error('Not a YouTube video URL');
  const rate = String(bitrate || DEFAULT_MP3_CONFIG.bitrate);
  return {
    url: normalized,
    downloadMode: 'audio',
    audioFormat: 'mp3',
    audioBitrate: MP3_BITRATES.includes(rate) ? rate : DEFAULT_MP3_CONFIG.bitrate,
    filenameStyle: 'basic',
  };
}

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

/** Builds "Video title [E minor, 9A].mp3" when a key is known. */
export function buildMp3Filename(title, key, serviceFilename) {
  const cleanTitle = String(title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  if (!cleanTitle) return sanitizeFilename(serviceFilename || 'BeatKey');
  let suffix = '';
  if (key && key.nameAscii) {
    suffix = ` [${key.nameAscii}${key.camelot ? `, ${key.camelot}` : ''}]`;
  }
  const base = cleanTitle.replace(/\.(mp3|m4a|webm|mp4)$/i, '');
  return sanitizeFilename(`${base}${suffix}`);
}

/**
 * Interprets a cobalt-compatible JSON response.
 * @returns {{ok: true, url: string, filename: string} | {ok: false, code: string, message: string}}
 */
export function interpretServiceResponse(data, httpStatus = 200) {
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      ok: false,
      code: 'auth',
      message: 'Сервис требует авторизацию или проверку капчей. Укажите другой инстанс в настройках.',
    };
  }
  if (httpStatus === 429) {
    return { ok: false, code: 'rate_limit', message: 'Сервис ограничил частоту запросов. Попробуйте через минуту.' };
  }
  if (httpStatus >= 500) {
    return { ok: false, code: 'server', message: `Сервис временно недоступен (HTTP ${httpStatus}).` };
  }
  if (!data || typeof data !== 'object') {
    return { ok: false, code: 'bad_response', message: 'Сервис вернул не JSON. Проверьте адрес в настройках.' };
  }

  if (data.status === 'tunnel' || data.status === 'redirect') {
    if (typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) {
      return { ok: false, code: 'bad_response', message: 'Сервис вернул некорректную ссылку на файл.' };
    }
    return { ok: true, url: data.url, filename: String(data.filename || 'BeatKey.mp3') };
  }

  if (data.status === 'local-processing') {
    return {
      ok: false,
      code: 'local_processing',
      message: 'Этот сервер требует локальной обработки файла — укажите другой инстанс или локальный MP3-сервис.',
    };
  }

  if (data.status === 'picker') {
    return { ok: false, code: 'picker', message: 'Ссылка ведёт не на одно видео. Откройте конкретный ролик на YouTube.' };
  }

  if (data.status === 'error') {
    const code = String(data.error?.code || 'error');
    return { ok: false, code, message: describeServiceError(code) };
  }

  return { ok: false, code: 'bad_response', message: 'Неожиданный ответ сервиса.' };
}

export function describeServiceError(code) {
  const raw = String(code || '');
  const lower = raw.toLowerCase();
  if (lower.includes('rate_limit') || lower.includes('rate limit')) {
    return 'Сервис ограничил частоту запросов. Попробуйте через минуту.';
  }
  if (lower.includes('auth') || lower.includes('captcha') || lower.includes('turnstile')) {
    return 'Сервис требует авторизацию или проверку капчей. Укажите другой инстанс в настройках.';
  }
  if (lower.includes('unsupported') && lower.includes('service')) {
    return 'Этот инстанс не поддерживает YouTube — укажите другой сервер.';
  }
  if (lower.includes('link') || lower.includes('unsupported')) {
    return 'Сервис не смог обработать эту ссылку. Проверьте, что видео доступно без входа в аккаунт.';
  }
  if (lower.includes('content') && lower.includes('unavailable')) {
    return 'Видео недоступно: сервис не смог получить его (возрастное ограничение, регион или удалённый ролик).';
  }
  if (lower.includes('empty') || lower.includes('no_media')) {
    return 'Сервис не нашёл аудио в этом видео.';
  }
  if (lower.includes('duration') || lower.includes('limit')) {
    return 'Видео длиннее лимита, установленного сервисом.';
  }
  return `Сервис не смог скачать MP3${raw ? ` (${raw})` : ''}.`;
}

/** Human-readable message for a network failure while contacting the service. */
export function describeNetworkError(error) {
  const name = String(error?.name || '');
  if (name === 'AbortError') return 'Сервис не ответил вовремя. Попробуйте ещё раз.';
  return 'Не удалось связаться с MP3-сервисом. Проверьте адрес в настройках и что сервис запущен.';
}

/** Builds the filename for a download, adding a unique suffix on repeat clicks. */
export function withCollisionSuffix(filename, attempt) {
  if (!attempt) return filename;
  return sanitizeFilename(filename.replace(/\.mp3$/i, ` (${attempt}).mp3`));
}
