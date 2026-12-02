'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

// Токен фиксируем до загрузки сервера, чтобы тесты не трогали bridge/.token
process.env.ZEROSCRIPT_TOKEN = 'test-token-123';
const { server } = require('../server');
const { validateActions } = require('../protocol');

let base;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const AUTH = { Authorization: 'Bearer test-token-123' };

async function call(method, pathname, { body, auth = true } = {}) {
  const headers = auth ? { ...AUTH } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('health доступен без токена', async () => {
  const { status, data } = await call('GET', '/api/health', { auth: false });
  assert.equal(status, 200);
  assert.equal(data.ok, true);
});

test('остальные эндпоинты без токена возвращают 401', async () => {
  const { status } = await call('GET', '/api/status', { auth: false });
  assert.equal(status, 401);
});

test('неверный токен отклоняется', async () => {
  const res = await fetch(base + '/api/status', { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(res.status, 401);
});

test('некорректная команда отклоняется с описанием проблем', async () => {
  const { status, data } = await call('POST', '/api/commands', {
    body: { actions: [{ action: 'explode' }, { action: 'create', parent: 'Workspace' }] },
  });
  assert.equal(status, 400);
  assert.ok(data.problems.some((p) => p.includes('unknown action')));
  assert.ok(data.problems.some((p) => p.includes('requires "className"')));
});

test('пустая команда отклоняется', async () => {
  const { status } = await call('POST', '/api/commands', { body: {} });
  assert.equal(status, 400);
});

test('валидатор принимает вложенное дерево create', () => {
  const problems = validateActions([{
    action: 'create',
    parent: 'Workspace',
    className: 'Model',
    name: 'Tower',
    children: [
      { className: 'Part', name: 'Base', properties: { Size: { type: 'Vector3', value: [4, 1, 4] } } },
      { className: 'Script', source: 'print("hi")' },
    ],
  }]);
  assert.deepEqual(problems, []);
});

test('валидатор ловит неверный className во вложенном узле', () => {
  const problems = validateActions([{
    action: 'create',
    parent: 'Workspace',
    className: 'Model',
    children: [{ className: '1 Bad Name' }],
  }]);
  assert.ok(problems.some((p) => p.includes('children[0]')));
});

test('полный цикл: агент ставит задачу, плагин забирает и отчитывается', async () => {
  // 1. Агент отправляет команду
  const submit = await call('POST', '/api/commands', {
    body: {
      label: 'test spawn',
      actions: [{ action: 'create', parent: 'Workspace', className: 'Part', name: 'Spawn' }],
    },
  });
  assert.equal(submit.status, 202);
  const id = submit.data.job.id;
  assert.equal(submit.data.job.status, 'queued');

  // 2. Плагин опрашивает мост и получает задачу
  const next = await call('GET', '/api/plugin/next?place=Test&placeId=1&version=0.1.0');
  assert.equal(next.data.job.id, id);
  assert.equal(next.data.job.actions[0].name, 'Spawn');

  // Повторный опрос не должен отдать ту же задачу (она уже running)
  const again = await call('GET', '/api/plugin/next');
  assert.equal(again.data.job, null);

  // 3. Агент видит статус running
  const mid = await call('GET', `/api/commands/${id}`);
  assert.equal(mid.data.job.status, 'running');

  // 4. Плагин присылает результат
  const result = await call('POST', '/api/plugin/result', {
    body: { id, ok: true, results: [{ ok: true, action: 'create', result: { path: 'Workspace/Spawn' } }] },
  });
  assert.equal(result.status, 200);

  // 5. Агент получает итог
  const done = await call('GET', `/api/commands/${id}`);
  assert.equal(done.data.job.status, 'done');
  assert.equal(done.data.job.ok, true);
  assert.equal(done.data.job.results[0].result.path, 'Workspace/Spawn');
});

test('ошибка в плагине переводит задачу в failed', async () => {
  const submit = await call('POST', '/api/commands', {
    body: { actions: [{ action: 'delete', path: 'Workspace/Missing' }] },
  });
  const id = submit.data.job.id;
  await call('GET', '/api/plugin/next');
  await call('POST', '/api/plugin/result', {
    body: { id, ok: false, results: [{ ok: false, action: 'delete', error: 'not found' }], error: 'delete: not found' },
  });
  const job = await call('GET', `/api/commands/${id}`);
  assert.equal(job.data.job.status, 'failed');
  assert.equal(job.data.job.error, 'delete: not found');
});

test('результат для задачи, которая не running, отклоняется', async () => {
  const submit = await call('POST', '/api/commands', {
    body: { actions: [{ action: 'ping' }] },
  });
  const { status } = await call('POST', '/api/plugin/result', {
    body: { id: submit.data.job.id, ok: true, results: [] },
  });
  assert.equal(status, 409);
});

test('статус показывает подключение плагина после опроса', async () => {
  await call('GET', '/api/plugin/next?place=Spawn%20Test&placeId=42&version=0.1.0');
  const { data } = await call('GET', '/api/status');
  assert.equal(data.pluginConnected, true);
  assert.equal(data.plugin.placeName, 'Spawn Test');
  assert.ok(data.actions.includes('create'));
});

test('неизвестная задача возвращает 404', async () => {
  const { status } = await call('GET', '/api/commands/job_does_not_exist');
  assert.equal(status, 404);
});
