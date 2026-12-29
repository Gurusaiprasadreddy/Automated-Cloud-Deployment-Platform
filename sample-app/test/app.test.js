import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import pino from 'pino';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const lines = [];
const logger = pino({ level: 'info' }, { write: (line) => lines.push(JSON.parse(line)) });
const state = { ready: true };
const config = loadConfig({ GIT_SHA: 'abc123' });
let server;
let base;

before(async () => {
  const app = createApp({ config, logger, state });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  lines.length = 0;
  state.ready = true;
});

test('/health is 200 while running and 503 while shutting down', async () => {
  const up = await fetch(`${base}/health`);
  assert.equal(up.status, 200);
  assert.equal((await up.json()).status, 'ok');
  assert.equal(lines.length, 0, 'passing health checks are not logged at info level');

  state.ready = false;
  assert.equal((await fetch(`${base}/health`)).status, 503);
});

test('/api/version identifies the release', async () => {
  const res = await fetch(`${base}/api/version`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { name: 'deployhub-sample-app', version: config.version, commit: 'abc123' });
});

test('requests are logged as structured data without the query string', async () => {
  const res = await fetch(`${base}/api/version?token=secret`);
  await res.text();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].path, '/api/version');
  assert.equal(lines[0].status, 200);
  assert.equal(lines[0].requestId, res.headers.get('x-request-id'));
  assert.ok(!JSON.stringify(lines).includes('secret'));
});

test('unknown paths return a JSON 404', async () => {
  const missing = await fetch(`${base}/nope`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Not found' });
  assert.equal(missing.headers.get('x-powered-by'), null);
});

test('configuration has defaults and rejects bad values', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.port, 3000);
  assert.equal(defaults.commit, 'local');
  assert.equal(loadConfig({ PORT: '8080' }).port, 8080);
  assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ LOG_LEVEL: 'loud' }), /LOG_LEVEL/);
});
