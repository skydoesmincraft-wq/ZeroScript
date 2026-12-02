#!/usr/bin/env node
'use strict';

/**
 * ZeroScript Bridge — локальный HTTP-мост между AI-агентом и плагином Roblox Studio.
 *
 *   агент / CLI  ──HTTP──▶  bridge (этот файл)  ◀──HTTP polling──  плагин Studio
 *
 * Без внешних зависимостей (только Node.js >= 18).
 * Слушает 127.0.0.1 по умолчанию. Все эндпоинты, кроме /api/health, требуют токен.
 *
 * Переменные окружения:
 *   ZEROSCRIPT_PORT   порт (по умолчанию 7878)
 *   ZEROSCRIPT_HOST   адрес (по умолчанию 127.0.0.1; 0.0.0.0 — только осознанно, см. docs/INSTALL.md)
 *   ZEROSCRIPT_TOKEN  токен; если не задан, берётся из bridge/.token или создаётся там
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ALLOWED_ACTIONS, validateActions } = require('./protocol');

const PORT = Number(process.env.ZEROSCRIPT_PORT || 7878);
const HOST = process.env.ZEROSCRIPT_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB — хватает для больших скриптов
const MAX_QUEUE = 100;
const MAX_HISTORY = 200;
const PLUGIN_STALE_MS = 5000;
const MAX_WAIT_MS = 60000;

const TOKEN_FILE = path.join(__dirname, '.token');

function loadToken() {
  if (process.env.ZEROSCRIPT_TOKEN) return process.env.ZEROSCRIPT_TOKEN.trim();
  try {
    const existing = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (existing) return existing;
  } catch (_) { /* файла нет — создадим */ }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

const TOKEN = loadToken();

/** Очередь задач. Задача = набор действий, которые плагин выполнит по порядку как один шаг отмены (Ctrl+Z). */
const jobs = new Map();   // id -> job
const queue = [];         // id в порядке поступления
let lastPluginPoll = 0;
let pluginInfo = null;    // данные о плагине из последнего poll

function newId() {
  return 'job_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
}

function publicJob(job) {
  return {
    id: job.id,
    label: job.label,
    status: job.status,          // queued | running | done | failed
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    ok: job.ok,
    results: job.results,
    error: job.error,
  };
}

function pluginConnected() {
  return Date.now() - lastPluginPoll < PLUGIN_STALE_MS;
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function sendError(res, status, message, extra) {
  send(res, status, Object.assign({ ok: false, error: message }, extra || {}));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authorized(req) {
  const header = req.headers['authorization'] || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- обработчики ----------

async function handleSubmit(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req) || '{}');
  } catch (err) {
    return sendError(res, err.status || 400, err.status === 413 ? 'body too large' : 'invalid JSON body');
  }

  const actions = Array.isArray(body.actions) ? body.actions : (body.action ? [body] : null);
  if (!actions || actions.length === 0) {
    return sendError(res, 400, 'expected {"actions": [...]} or a single action object');
  }
  const problems = validateActions(actions);
  if (problems.length) {
    return sendError(res, 400, 'invalid actions', { problems });
  }
  if (queue.length >= MAX_QUEUE) {
    return sendError(res, 429, 'queue is full, wait for pending jobs');
  }

  const job = {
    id: newId(),
    label: typeof body.label === 'string' ? body.label.slice(0, 200) : 'ZeroScript command',
    actions,
    stopOnError: body.stopOnError !== false,
    status: 'queued',
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    ok: null,
    results: [],
    error: null,
  };
  jobs.set(job.id, job);
  queue.push(job.id);
  trimHistory();

  const wait = Math.min(Math.max(Number(body.waitMs) || 0, 0), MAX_WAIT_MS);
  if (wait > 0) await waitForJob(job, wait);
  return send(res, 202, { ok: true, job: publicJob(job) });
}

function trimHistory() {
  if (jobs.size <= MAX_HISTORY) return;
  for (const [id, job] of jobs) {
    if (jobs.size <= MAX_HISTORY) break;
    if (job.status === 'done' || job.status === 'failed') jobs.delete(id);
  }
}

async function waitForJob(job, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && (job.status === 'queued' || job.status === 'running')) {
    await sleep(200);
  }
}

async function handleGetJob(req, res, id, url) {
  const job = jobs.get(id);
  if (!job) return sendError(res, 404, 'job not found');
  const wait = Math.min(Math.max(Number(url.searchParams.get('waitMs')) || 0, 0), MAX_WAIT_MS);
  if (wait > 0) await waitForJob(job, wait);
  return send(res, 200, { ok: true, job: publicJob(job) });
}

function handleListJobs(res) {
  const list = [...jobs.values()].slice(-50).reverse().map((j) => ({
    id: j.id, label: j.label, status: j.status, createdAt: j.createdAt, ok: j.ok,
  }));
  return send(res, 200, { ok: true, jobs: list });
}

function handleStatus(res) {
  return send(res, 200, {
    ok: true,
    bridge: { version: '0.1.0', host: HOST, port: PORT },
    pluginConnected: pluginConnected(),
    plugin: pluginInfo,
    queued: queue.length,
    actions: Object.keys(ALLOWED_ACTIONS),
  });
}

function handleHealth(res) {
  return send(res, 200, { ok: true, pluginConnected: pluginConnected() });
}

/** Плагин забирает следующую задачу. Задача переходит в статус running. */
function handlePluginNext(req, res, url) {
  lastPluginPoll = Date.now();
  pluginInfo = {
    placeName: url.searchParams.get('place') || null,
    placeId: url.searchParams.get('placeId') || null,
    pluginVersion: url.searchParams.get('version') || null,
    lastPollAt: new Date().toISOString(),
  };

  while (queue.length) {
    const id = queue.shift();
    const job = jobs.get(id);
    if (!job || job.status !== 'queued') continue;
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    return send(res, 200, {
      ok: true,
      job: { id: job.id, label: job.label, stopOnError: job.stopOnError, actions: job.actions },
    });
  }
  return send(res, 200, { ok: true, job: null });
}

async function handlePluginResult(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req) || '{}');
  } catch (err) {
    return sendError(res, err.status || 400, 'invalid JSON body');
  }
  const job = jobs.get(body.id);
  if (!job) return sendError(res, 404, 'job not found');
  if (job.status !== 'running') return sendError(res, 409, 'job is not running');

  job.status = body.ok ? 'done' : 'failed';
  job.ok = Boolean(body.ok);
  job.results = Array.isArray(body.results) ? body.results : [];
  job.error = body.error ? String(body.error) : null;
  job.finishedAt = new Date().toISOString();
  return send(res, 200, { ok: true });
}

// ---------- маршрутизация ----------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;
    const method = req.method;

    if (method === 'GET' && pathname === '/api/health') return handleHealth(res);

    if (!authorized(req)) return sendError(res, 401, 'unauthorized: send Authorization: Bearer <token>');

    if (method === 'GET' && pathname === '/api/status') return handleStatus(res);
    if (method === 'POST' && pathname === '/api/commands') return await handleSubmit(req, res);
    if (method === 'GET' && pathname === '/api/commands') return handleListJobs(res);

    const jobMatch = /^\/api\/commands\/([\w-]+)$/.exec(pathname);
    if (method === 'GET' && jobMatch) return await handleGetJob(req, res, jobMatch[1], url);

    if (method === 'GET' && pathname === '/api/plugin/next') return handlePluginNext(req, res, url);
    if (method === 'POST' && pathname === '/api/plugin/result') return await handlePluginResult(req, res);

    return sendError(res, 404, 'not found');
  } catch (err) {
    console.error('[bridge] internal error:', err);
    if (!res.headersSent) sendError(res, 500, 'internal error');
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`ZeroScript Bridge слушает http://${HOST}:${PORT}`);
    console.log(`Токен: ${TOKEN}`);
    console.log(`(токен также хранится в ${TOKEN_FILE}, если не задан ZEROSCRIPT_TOKEN)`);
    console.log('Ожидаю плагин Roblox Studio...');
  });
}

module.exports = { server, TOKEN };
