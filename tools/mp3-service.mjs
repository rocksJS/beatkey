#!/usr/bin/env node
/*
 * BeatKey local MP3 service (reference implementation).
 *
 * A tiny localhost HTTP server with a cobalt-compatible API that extracts
 * audio from YouTube with yt-dlp + ffmpeg and returns an MP3 download link:
 *
 *   POST http://127.0.0.1:8787/
 *   { "url": "https://www.youtube.com/watch?v=...", "audioFormat": "mp3", "audioBitrate": "320" }
 *   -> { "status": "redirect", "url": "http://127.0.0.1:8787/file/<id>.mp3", "filename": "<id>.mp3" }
 *
 * Requirements on the machine:
 *   - Node.js 18+
 *   - yt-dlp  (https://github.com/yt-dlp/yt-dlp/releases)
 *   - ffmpeg  (https://ffmpeg.org) — needed to encode MP3
 *
 * Environment variables:
 *   PORT=8787  HOST=127.0.0.1
 *   YTDLP=yt-dlp            path to yt-dlp executable
 *   FFMPEG=                 path to ffmpeg executable or its folder (optional if in PATH)
 *   WORK_DIR=               where temporary MP3 files are stored
 *   FILE_TTL_MS=3600000     how long finished files are kept
 *
 * Usage:
 *   node tools/mp3-service.mjs
 *   YTDLP=C:\path\yt-dlp.exe FFMPEG=C:\ffmpeg\bin\ffmpeg.exe node tools/mp3-service.mjs
 *
 * Only run it on localhost. It downloads content at the request of the user;
 * use it only for material you are allowed to download.
 */

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, statSync, unlink } from 'node:fs';
import { createReadStream, existsSync } from 'node:fs';
import { normalizeYouTubeUrl } from '../mp3-service.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const YTDLP = process.env.YTDLP || 'yt-dlp';
const FFMPEG = process.env.FFMPEG || '';
const WORK_DIR = process.env.WORK_DIR || path.join(os.tmpdir(), 'beatkey-mp3-service');
const FILE_TTL_MS = Number(process.env.FILE_TTL_MS || 60 * 60 * 1000);
const JOB_TIMEOUT_MS = 180000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_JOBS = 2;
const ALLOWED_BITRATES = new Set(['320', '256', '192', '128']);

mkdirSync(WORK_DIR, { recursive: true });

/** @type {Map<string, { path: string, createdAt: number, filename: string }>} */
const files = new Map();
let activeJobs = 0;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Access-Control-Allow-Methods': 'POST, GET, HEAD, OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, code, context) {
  sendJson(res, 200, { status: 'error', error: context ? { code, context } : { code } });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function runYtDlp(videoUrl, jobId, bitrate) {
  return new Promise((resolve, reject) => {
    const outputTemplate = path.join(WORK_DIR, `${jobId}.%(ext)s`);
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '-f', 'bestaudio/best',
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', `${bitrate}K`,
      '-o', outputTemplate,
    ];
    if (FFMPEG) args.push('--ffmpeg-location', FFMPEG);
    args.push(videoUrl);

    const child = spawn(YTDLP, args, { windowsHide: true });
    let stderr = '';
    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(Object.assign(new Error('yt-dlp timed out'), { code: 'TIMEOUT' }));
    }, JOB_TIMEOUT_MS);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString().slice(-4000); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(`Cannot start yt-dlp: ${error.message}`), { code: 'SPAWN' }));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(Object.assign(new Error(stderr || stdout || `yt-dlp exited with code ${code}`), { code: 'YTDLP' }));
    });
  });
}

function classifyYtDlpError(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('sign in') || t.includes('age') || t.includes('private') || t.includes('unavailable') || t.includes('removed')) {
    return 'error.api.content.unavailable';
  }
  if (t.includes('unsupported url') || t.includes('is not a valid url')) return 'error.api.link.unsupported';
  if (t.includes('429') || t.includes('too many requests')) return 'error.api.rate_limit';
  return 'error.api.unknown';
}

async function handleDownload(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendError(res, 'error.api.invalid_body');
    return;
  }

  const videoUrl = normalizeYouTubeUrl(body?.url);
  if (!videoUrl) {
    sendError(res, 'error.api.link.unsupported');
    return;
  }
  if (body?.downloadMode && body.downloadMode !== 'auto' && body.downloadMode !== 'audio') {
    sendError(res, 'error.api.link.unsupported');
    return;
  }
  if (body?.audioFormat && !['mp3', 'best'].includes(String(body.audioFormat))) {
    sendError(res, 'error.api.link.unsupported');
    return;
  }
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    sendError(res, 'error.api.rate_limit');
    return;
  }
  const bitrate = ALLOWED_BITRATES.has(String(body?.audioBitrate)) ? String(body.audioBitrate) : '320';

  activeJobs += 1;
  const jobId = randomUUID();
  const startedAt = Date.now();
  console.log(`[mp3] job ${jobId}: ${videoUrl} (${bitrate} kbps)`);
  try {
    await runYtDlp(videoUrl, jobId, bitrate);
    const mp3Path = path.join(WORK_DIR, `${jobId}.mp3`);
    if (!existsSync(mp3Path)) {
      sendError(res, 'error.api.no_media');
      return;
    }
    files.set(jobId, { path: mp3Path, createdAt: Date.now(), filename: `${jobId}.mp3` });
    const sizeKb = Math.round(statSync(mp3Path).size / 1024);
    console.log(`[mp3] job ${jobId}: ready, ${sizeKb} KB in ${Math.round((Date.now() - startedAt) / 100) / 10}s`);
    sendJson(res, 200, {
      status: 'redirect',
      url: `http://${HOST}:${PORT}/file/${jobId}.mp3`,
      filename: `${jobId}.mp3`,
    });
  } catch (error) {
    console.error(`[mp3] job ${jobId}: failed (${error.code || 'ERR'}): ${String(error.message).split('\n').slice(-2).join(' ').slice(0, 240)}`);
    if (error.code === 'SPAWN') sendError(res, 'error.api.service.unavailable');
    else sendError(res, classifyYtDlpError(error.message));
  } finally {
    activeJobs -= 1;
  }
}

function serveFile(req, res, jobId) {
  const entry = files.get(jobId);
  if (!entry || !existsSync(entry.path)) {
    sendJson(res, 404, { status: 'error', error: { code: 'error.api.not_found' } });
    return;
  }
  let size;
  try {
    size = statSync(entry.path).size;
  } catch {
    sendJson(res, 404, { status: 'error', error: { code: 'error.api.not_found' } });
    return;
  }
  // No Content-Disposition on purpose: Chrome honours that header over the
  // filename passed to chrome.downloads.download, and the extension builds a
  // nicer name (video title + key + Camelot).
  const headers = {
    'Content-Type': 'audio/mpeg',
    'Content-Length': size,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(entry.path).on('error', () => res.destroy()).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Accept',
        'Access-Control-Allow-Methods': 'POST, GET, HEAD, OPTIONS',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (url.pathname === '/') {
        sendJson(res, 200, {
          service: 'beatkey-local-mp3',
          cobalt: { version: 'local-ytdlp', services: ['youtube'] },
          ytdlp: YTDLP,
          ffmpeg: FFMPEG || '(from PATH)',
          workDir: WORK_DIR,
        });
        return;
      }
      const match = /^\/file\/([a-f0-9-]{36})\.mp3$/i.exec(url.pathname);
      if (match) {
        serveFile(req, res, match[1].toLowerCase());
        return;
      }
      sendJson(res, 404, { status: 'error', error: { code: 'error.api.not_found' } });
      return;
    }
    if (req.method === 'POST') {
      await handleDownload(req, res);
      return;
    }
    sendJson(res, 405, { status: 'error', error: { code: 'error.api.method_not_allowed' } });
  } catch (error) {
    console.error('[mp3] request error:', error);
    if (!res.headersSent) sendJson(res, 500, { status: 'error', error: { code: 'error.api.unknown' } });
    else res.destroy();
  }
});

function cleanup() {
  const now = Date.now();
  for (const [id, entry] of files) {
    if (now - entry.createdAt < FILE_TTL_MS) continue;
    files.delete(id);
    unlink(entry.path, () => {});
  }
}
setInterval(cleanup, 10 * 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`[mp3] BeatKey local MP3 service: http://${HOST}:${PORT}/`);
  console.log(`[mp3] yt-dlp: ${YTDLP}`);
  console.log(`[mp3] ffmpeg: ${FFMPEG || '(from PATH)'}`);
  console.log(`[mp3] work dir: ${WORK_DIR}`);
});

server.on('error', (error) => {
  console.error('[mp3] server error:', error.message);
  process.exit(1);
});
