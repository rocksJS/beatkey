import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MP3_CONFIG,
  MP3_CONFIG_KEY,
  normalizeEndpoint,
  originPatternFor,
  isLocalEndpoint,
  normalizeYouTubeUrl,
  isYouTubeUrl,
  buildAudioRequest,
  sanitizeFilename,
  buildMp3Filename,
  interpretServiceResponse,
  describeServiceError,
  describeNetworkError,
  withCollisionSuffix,
} from '../mp3-service.js';

test('YouTube URL normalisation accepts watch, shorts, live, youtu.be and music links', () => {
  const id = 'zcwT0YkAnJk';
  const expected = `https://www.youtube.com/watch?v=${id}`;
  const inputs = [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&t=42s&list=PL123`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}&feature=share`,
    `https://youtu.be/${id}?t=10`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube.com/embed/${id}`,
    `http://www.youtube.com/watch?v=${id}`,
    `  https://www.youtube.com/watch?v=${id}  `,
  ];
  for (const input of inputs) assert.equal(normalizeYouTubeUrl(input), expected, input);
  assert.equal(isYouTubeUrl(`https://youtu.be/${id}`), true);
});

test('YouTube URL normalisation rejects non-video and non-YouTube links', () => {
  const rejected = [
    '',
    null,
    undefined,
    'не ссылка',
    'https://www.youtube.com/',
    'https://www.youtube.com/feed/subscriptions',
    'https://www.youtube.com/@channel',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=abcdefghijk1', // 12 chars
    'https://www.youtube.com/watch?list=PL123',
    'https://youtu.be/',
    'https://example.com/watch?v=zcwT0YkAnJk',
    'https://notyoutube.com/watch?v=zcwT0YkAnJk',
    'javascript:alert(1)',
    'file:///C:/beat.mp3',
    'ftp://youtube.com/watch?v=zcwT0YkAnJk',
  ];
  for (const input of rejected) {
    assert.equal(normalizeYouTubeUrl(input), '', String(input));
    assert.equal(isYouTubeUrl(input), false, String(input));
  }
});

test('buildAudioRequest produces a cobalt-compatible body', () => {
  assert.deepEqual(buildAudioRequest('https://youtu.be/zcwT0YkAnJk', '256'), {
    url: 'https://www.youtube.com/watch?v=zcwT0YkAnJk',
    downloadMode: 'audio',
    audioFormat: 'mp3',
    audioBitrate: '256',
    filenameStyle: 'basic',
  });
  // Unknown bitrate falls back to the default.
  assert.equal(buildAudioRequest('https://youtu.be/zcwT0YkAnJk', '999').audioBitrate, DEFAULT_MP3_CONFIG.bitrate);
  assert.equal(buildAudioRequest('https://youtu.be/zcwT0YkAnJk').audioBitrate, '320');
  assert.throws(() => buildAudioRequest('https://example.com/video', '320'), /Not a YouTube video URL/);
});

test('endpoint normalisation, local detection and Chrome match pattern', () => {
  assert.equal(normalizeEndpoint('http://127.0.0.1:8787'), 'http://127.0.0.1:8787/');
  assert.equal(normalizeEndpoint('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/');
  assert.equal(normalizeEndpoint(' https://cobalt.example.com/api '), 'https://cobalt.example.com/api');
  assert.equal(normalizeEndpoint('https://cobalt.example.com/api/'), 'https://cobalt.example.com/api/');
  assert.equal(normalizeEndpoint('http://localhost:8787/#frag'), 'http://localhost:8787/');
  assert.equal(normalizeEndpoint(''), '');
  assert.equal(normalizeEndpoint('   '), '');
  assert.equal(normalizeEndpoint('ftp://host/'), '');
  assert.equal(normalizeEndpoint('javascript:alert(1)'), '');
  assert.equal(normalizeEndpoint('not a url'), '');
  assert.equal(normalizeEndpoint('http://'), '');

  assert.equal(isLocalEndpoint('http://127.0.0.1:8787/'), true);
  assert.equal(isLocalEndpoint('http://localhost:8787/'), true);
  assert.equal(isLocalEndpoint('https://cobalt.example.com/'), false);
  assert.equal(isLocalEndpoint('bad'), false);

  assert.equal(originPatternFor('https://cobalt.example.com/api'), 'https://cobalt.example.com/*');
  assert.equal(originPatternFor('http://127.0.0.1:8787/'), 'http://127.0.0.1/*');
  assert.equal(originPatternFor('not a url'), '');
});

test('sanitizeFilename strips dangerous characters and keeps .mp3', () => {
  assert.equal(sanitizeFilename('BeatKey'), 'BeatKey.mp3');
  assert.equal(sanitizeFilename('E minor (9A).mp3'), 'E minor (9A).mp3');
  assert.equal(sanitizeFilename('E minor (9A).MP3'), 'E minor (9A).MP3');
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j.mp3'), 'a b c d e f g h i j.mp3');
  assert.equal(sanitizeFilename('line\nbreak\tname.mp3'), 'line break name.mp3');
  assert.equal(sanitizeFilename('..hidden..', 'Fallback'), 'hidden.mp3');
  assert.equal(sanitizeFilename('', 'Fallback'), 'Fallback.mp3');
  assert.equal(sanitizeFilename('   '), 'BeatKey.mp3');
  assert.equal(sanitizeFilename('CON'), '_CON.mp3');
  assert.equal(sanitizeFilename('nul.mp3'), '_nul.mp3');
  const long = sanitizeFilename('x'.repeat(400) + '.mp3');
  assert.ok(long.length <= 134);
  assert.ok(long.endsWith('.mp3'));
});

test('buildMp3Filename combines video title and key', () => {
  const key = { nameAscii: 'E minor', camelot: '9A' };
  assert.equal(
    buildMp3Filename('Melodic Type Beat - "Flutes In C Minor" | Trap Type Beat 2024 - YouTube', key, 'abc.mp3'),
    'Melodic Type Beat - Flutes In C Minor Trap Type Beat 2024 [E minor, 9A].mp3',
  );
  assert.equal(buildMp3Filename('Test.mp3', key, 'x.mp3'), 'Test [E minor, 9A].mp3');
  assert.equal(buildMp3Filename('', key, 'service-name.mp3'), 'service-name.mp3');
  assert.equal(buildMp3Filename('Video', null, 'x.mp3'), 'Video.mp3');
  assert.equal(buildMp3Filename('a/b:c', key, 'x.mp3'), 'a b c [E minor, 9A].mp3');
});

test('interpretServiceResponse handles tunnel, redirect and all error shapes', () => {
  const ok = interpretServiceResponse({ status: 'redirect', url: 'http://127.0.0.1:8787/file/a.mp3', filename: 'a.mp3' });
  assert.deepEqual(ok, { ok: true, url: 'http://127.0.0.1:8787/file/a.mp3', filename: 'a.mp3' });

  const tunnel = interpretServiceResponse({ status: 'tunnel', url: 'https://cdn.example/a.mp3' });
  assert.equal(tunnel.ok, true);
  assert.equal(tunnel.filename, 'BeatKey.mp3');

  const badUrl = interpretServiceResponse({ status: 'redirect', url: 'javascript:alert(1)' });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, 'bad_response');

  const local = interpretServiceResponse({ status: 'local-processing' });
  assert.equal(local.ok, false);
  assert.equal(local.code, 'local_processing');

  const picker = interpretServiceResponse({ status: 'picker', picker: [] });
  assert.equal(picker.ok, false);
  assert.equal(picker.code, 'picker');

  const unsupported = interpretServiceResponse({ status: 'error', error: { code: 'error.api.link.unsupported' } });
  assert.equal(unsupported.ok, false);
  assert.ok(/обработать эту ссылку/.test(unsupported.message));

  const rate = interpretServiceResponse({ status: 'error', error: { code: 'error.api.rate_limit' } });
  assert.ok(/частоту запросов/.test(rate.message));

  const noService = interpretServiceResponse({ status: 'error', error: { code: 'error.api.service.unsupported' } });
  assert.ok(/не поддерживает YouTube/.test(noService.message));

  const auth = interpretServiceResponse({ status: 'error', error: { code: 'error.api.auth.missing' } });
  assert.ok(/авторизацию или проверку капчей/.test(auth.message));

  assert.equal(interpretServiceResponse({}, 401).code, 'auth');
  assert.equal(interpretServiceResponse({}, 403).code, 'auth');
  assert.equal(interpretServiceResponse({}, 429).code, 'rate_limit');
  assert.equal(interpretServiceResponse({}, 502).code, 'server');
  assert.equal(interpretServiceResponse(null, 200).code, 'bad_response');
  assert.equal(interpretServiceResponse({ status: 'weird' }, 200).code, 'bad_response');
});

test('error descriptions and network errors are user-friendly', () => {
  assert.match(describeServiceError('error.api.rate_limit'), /частоту запросов/);
  assert.match(describeServiceError('error.api.content.unavailable'), /Видео недоступно/);
  assert.match(describeServiceError('error.api.duration.limit'), /длиннее лимита/);
  assert.match(describeServiceError('error.api.something_new'), /error\.api\.something_new/);
  assert.match(describeNetworkError({ name: 'AbortError' }), /не ответил вовремя/);
  assert.match(describeNetworkError(new TypeError('Failed to fetch')), /Не удалось связаться/);
  assert.equal(withCollisionSuffix('Track.mp3', 0), 'Track.mp3');
  assert.equal(withCollisionSuffix('Track.mp3', 2), 'Track (2).mp3');
  assert.equal(MP3_CONFIG_KEY, 'beatkey.mp3Config');
});
