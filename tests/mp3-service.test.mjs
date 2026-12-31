import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Y2MATE_HOME,
  Y2MATE_INIT,
  normalizeYouTubeUrl,
  isYouTubeUrl,
  extractYouTubeId,
  y2mateTabUrl,
  y2mateTabUrlForVideo,
  sanitizeFilename,
  buildMp3Filename,
  parseY2MateToken,
  buildY2MateInitUrl,
  buildY2MateConvertUrl,
  buildY2MateProgressUrl,
  buildY2MateFinalUrl,
  interpretY2MateResponse,
  describeY2MateError,
  describeHttpError,
  describeNetworkError,
  progressMessage,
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
  for (const input of inputs) {
    assert.equal(normalizeYouTubeUrl(input), expected, input);
    assert.equal(extractYouTubeId(input), id, input);
  }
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
    assert.equal(extractYouTubeId(input), '', String(input));
    assert.equal(isYouTubeUrl(input), false, String(input));
  }
});

test('y2mate manual fallback links match the bookmarklet format', () => {
  assert.equal(y2mateTabUrl('zcwT0YkAnJk'), 'https://y2mate.gs/#zcwT0YkAnJk/mp3');
  assert.equal(y2mateTabUrl('short'), '');
  assert.equal(y2mateTabUrlForVideo('https://youtu.be/zcwT0YkAnJk?t=5'), 'https://y2mate.gs/#zcwT0YkAnJk/mp3');
  assert.equal(y2mateTabUrlForVideo('https://www.youtube.com/shorts/zcwT0YkAnJk'), 'https://y2mate.gs/#zcwT0YkAnJk/mp3');
  assert.equal(y2mateTabUrlForVideo('https://example.com/'), '');
  assert.equal(Y2MATE_HOME, 'https://y2-mate.sc/');
  assert.equal(Y2MATE_INIT, 'https://eta.etacloud.org/api/v1/init');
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

test('buildMp3Filename combines video title, key and BPM', () => {
  const key = { nameAscii: 'E minor', camelot: '9A' };
  assert.equal(
    buildMp3Filename('Melodic Type Beat - "Flutes In C Minor" | Trap Type Beat 2024 - YouTube', key, 'abc.mp3', 128),
    'Melodic Type Beat - Flutes In C Minor Trap Type Beat 2024 [E minor, 9A, 128 BPM].mp3',
  );
  assert.equal(buildMp3Filename('Test.mp3', key, 'x.mp3'), 'Test [E minor, 9A].mp3');
  assert.equal(buildMp3Filename('Test.mp3', key, 'x.mp3', 140), 'Test [E minor, 9A, 140 BPM].mp3');
  assert.equal(buildMp3Filename('Video', null, 'x.mp3', 90.4), 'Video [90 BPM].mp3');
  assert.equal(buildMp3Filename('Video', null, 'x.mp3', 0), 'Video.mp3');
  assert.equal(buildMp3Filename('Video', null, 'x.mp3', 'nope'), 'Video.mp3');
  assert.equal(buildMp3Filename('', key, 'service-name.mp3', 128), 'service-name.mp3');
  assert.equal(buildMp3Filename('Video', null, 'x.mp3'), 'Video.mp3');
  assert.equal(buildMp3Filename('a/b:c', key, 'x.mp3', 128), 'a b c [E minor, 9A, 128 BPM].mp3');
});

test('parseY2MateToken reads the inline token and rejects malformed HTML', () => {
  const html = '<html><body><script>var token={"signature":"dsDPS1eiu20fPdshWJeeBQ","expires":1798269059};</script></body></html>';
  assert.deepEqual(parseY2MateToken(html), { signature: 'dsDPS1eiu20fPdshWJeeBQ', expires: 1798269059 });
  assert.deepEqual(parseY2MateToken('var token = {"signature":"abc","expires":"123"};'), { signature: 'abc', expires: 123 });
  assert.equal(parseY2MateToken('<html>no token here</html>'), null);
  assert.equal(parseY2MateToken('var token={"signature":"","expires":1};'), null);
  assert.equal(parseY2MateToken('var token={"signature":"abc"};'), null);
  assert.equal(parseY2MateToken('var token={bad json};'), null);
  assert.equal(parseY2MateToken(null), null);
});

test('Y2Mate URL builders append signed parameters correctly', () => {
  assert.equal(buildY2MateInitUrl(123), 'https://eta.etacloud.org/api/v1/init?_=123');
  const convert = 'https://coccco.etacloud.org/api/v1/convert?sig=a%2Fb%2Bc';
  assert.equal(
    buildY2MateConvertUrl(convert, 'zcwT0YkAnJk', 777),
    'https://coccco.etacloud.org/api/v1/convert?sig=a%2Fb%2Bc&v=zcwT0YkAnJk&f=mp3&_=777',
  );
  assert.equal(buildY2MateConvertUrl(convert, 'short', 777), '');
  assert.equal(buildY2MateConvertUrl('', 'zcwT0YkAnJk', 777), '');
  assert.equal(
    buildY2MateProgressUrl('https://x.etacloud.org/api/v1/progress?sig=q', 5),
    'https://x.etacloud.org/api/v1/progress?sig=q&_=5',
  );
  assert.equal(buildY2MateProgressUrl('', 5), '');
  assert.equal(
    buildY2MateFinalUrl('https://x.etacloud.org/api/v1/download?sig=q', 'zcwT0YkAnJk'),
    'https://x.etacloud.org/api/v1/download?sig=q&v=zcwT0YkAnJk&f=mp3&r=y2-mate.sc',
  );
  assert.equal(buildY2MateFinalUrl('https://x.etacloud.org/api/v1/download', 'zcwT0YkAnJk'), 'https://x.etacloud.org/api/v1/download?v=zcwT0YkAnJk&f=mp3&r=y2-mate.sc');
  assert.equal(buildY2MateFinalUrl('', 'zcwT0YkAnJk'), '');
  assert.equal(buildY2MateFinalUrl('https://x/y', 'bad'), '');
});

test('interpretY2MateResponse handles init, convert redirects, progress and errors', () => {
  const convertUrl = 'https://c.etacloud.org/api/v1/convert?sig=abc';
  const init = interpretY2MateResponse({ convertURL: convertUrl }, 'init');
  assert.deepEqual(init, { ok: true, convertUrl });

  const hop = interpretY2MateResponse({ error: 0, redirect: 1, redirectURL: 'https://c.etacloud.org/api/v1/convert?sig=def' }, 'convert');
  assert.deepEqual(hop, { ok: true, redirectUrl: 'https://c.etacloud.org/api/v1/convert?sig=def' });

  const ready = interpretY2MateResponse(
    { error: 0, progressURL: 'https://c.etacloud.org/api/v1/progress?sig=p', downloadURL: 'https://c.etacloud.org/api/v1/download?sig=d', title: 'Track' },
    'convert',
  );
  assert.deepEqual(ready, {
    ok: true,
    progressUrl: 'https://c.etacloud.org/api/v1/progress?sig=p',
    downloadUrl: 'https://c.etacloud.org/api/v1/download?sig=d',
    title: 'Track',
  });

  assert.deepEqual(interpretY2MateResponse({ error: 0, progress: 2, title: 'Track' }, 'progress'), { ok: true, progress: 2, title: 'Track' });
  assert.deepEqual(interpretY2MateResponse({ progress: '3' }, 'progress'), { ok: true, progress: 3, title: '' });

  assert.equal(interpretY2MateResponse(null, 'init').ok, false);
  assert.equal(interpretY2MateResponse({}, 'init').code, 'bad_response');
  assert.equal(interpretY2MateResponse({ convertURL: 'javascript:alert(1)' }, 'init').ok, false);
  assert.equal(interpretY2MateResponse({ progressURL: 'not-a-url', downloadURL: 'https://x/d' }, 'convert').ok, false);
  assert.equal(interpretY2MateResponse({ progressURL: 'https://x/p' }, 'convert').ok, false);
  assert.equal(interpretY2MateResponse({ progress: -1 }, 'progress').ok, false);
  assert.equal(interpretY2MateResponse({ progress: 'nope' }, 'progress').ok, false);

  const err = interpretY2MateResponse({ error: 215 }, 'convert');
  assert.equal(err.ok, false);
  assert.equal(err.code, 'y2mate_215');
  assert.match(err.message, /код 215/);
  assert.match(interpretY2MateResponse({ error: 429 }, 'init').message, /частоту запросов/);
});

test('error descriptions and progress messages are user-friendly', () => {
  assert.match(describeY2MateError(403), /403/);
  assert.match(describeY2MateError(429), /частоту запросов/);
  assert.match(describeY2MateError(502), /временно недоступен/);
  assert.match(describeY2MateError(999), /код 999/);
  assert.match(describeHttpError(403), /403/);
  assert.match(describeHttpError(429), /частоту запросов/);
  assert.match(describeHttpError(502), /временно недоступен/);
  assert.match(describeHttpError(404), /HTTP 404/);
  assert.match(describeNetworkError({ name: 'AbortError' }), /не ответил вовремя/);
  assert.match(describeNetworkError(new TypeError('Failed to fetch')), /Не удалось связаться/);
  assert.match(progressMessage(0), /проверяет видео/);
  assert.match(progressMessage(1), /извлекает аудио/);
  assert.match(progressMessage(2), /конвертирует в MP3/);
  assert.match(progressMessage(3), /готовит файл/);
});
