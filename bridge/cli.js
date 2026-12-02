#!/usr/bin/env node
'use strict';

/**
 * Простой клиент для ZeroScript Bridge.
 *
 *   node bridge/cli.js health
 *   node bridge/cli.js status
 *   node bridge/cli.js submit examples/create-spawn.json --wait
 *   node bridge/cli.js submit - --wait < command.json
 *   node bridge/cli.js get <jobId>
 *   node bridge/cli.js jobs
 *   node bridge/cli.js check examples/create-spawn.json     (проверка без отправки)
 *
 * URL:   ZEROSCRIPT_URL   (по умолчанию http://127.0.0.1:7878)
 * Токен: ZEROSCRIPT_TOKEN или файл bridge/.token
 */

const fs = require('node:fs');
const path = require('node:path');
const { validateActions } = require('./protocol');

const BASE = (process.env.ZEROSCRIPT_URL || 'http://127.0.0.1:7878').replace(/\/$/, '');

function getToken() {
  if (process.env.ZEROSCRIPT_TOKEN) return process.env.ZEROSCRIPT_TOKEN.trim();
  try {
    return fs.readFileSync(path.join(__dirname, '.token'), 'utf8').trim();
  } catch (_) {
    throw new Error('Токен не найден. Задайте ZEROSCRIPT_TOKEN или запустите сервер, чтобы создался bridge/.token');
  }
}

async function request(method, pathname, body) {
  const headers = { Authorization: `Bearer ${getToken()}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`${res.status} ${data.error || text}`);
    err.data = data;
    throw err;
  }
  return data;
}

function readInput(file) {
  if (!file || file === '-') return fs.readFileSync(0, 'utf8');
  return fs.readFileSync(file, 'utf8');
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function waitForFinish(id) {
  for (;;) {
    const { job } = await request('GET', `/api/commands/${id}?waitMs=20000`);
    if (job.status === 'done' || job.status === 'failed') return job;
    process.stderr.write(`статус: ${job.status}...\n`);
  }
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const waitFlag = args.includes('--wait');
  const positional = args.filter((a) => !a.startsWith('--'));

  switch (cmd) {
    case 'health':
      return printJson(await request('GET', '/api/health'));

    case 'status':
      return printJson(await request('GET', '/api/status'));

    case 'jobs':
      return printJson(await request('GET', '/api/commands'));

    case 'get': {
      if (!positional[0]) throw new Error('usage: get <jobId>');
      return printJson(await request('GET', `/api/commands/${positional[0]}`));
    }

    case 'check': {
      const payload = JSON.parse(readInput(positional[0]));
      const actions = Array.isArray(payload.actions) ? payload.actions : [payload];
      const problems = validateActions(actions);
      if (problems.length) {
        console.error('Команда некорректна:\n- ' + problems.join('\n- '));
        process.exitCode = 1;
      } else {
        console.log(`OK: ${actions.length} действий(я), ошибок нет`);
      }
      return;
    }

    case 'submit': {
      const payload = JSON.parse(readInput(positional[0]));
      const data = await request('POST', '/api/commands', payload);
      if (!waitFlag) return printJson(data);
      const job = await waitForFinish(data.job.id);
      printJson(job);
      if (job.status === 'failed') process.exitCode = 1;
      return;
    }

    case undefined:
    case 'help':
    case '--help':
      console.log('Команды: health | status | submit <file|-> [--wait] | get <id> | jobs | check <file|->');
      return;

    default:
      throw new Error(`неизвестная команда: ${cmd}`);
  }
}

main().catch((err) => {
  console.error('Ошибка:', err.message);
  if (err.data && err.data.problems) console.error(err.data.problems.map((p) => '- ' + p).join('\n'));
  if (/fetch failed|ECONNREFUSED/.test(err.message) || (err.cause && /ECONNREFUSED/.test(String(err.cause)))) {
    console.error(`Не удалось подключиться к ${BASE}. Запущен ли bridge (node bridge/server.js)?`);
  }
  process.exitCode = 1;
});
