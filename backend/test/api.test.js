import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { SimulatedDriver } from '../src/deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { Project } from '../src/models/index.js';
import { connect, disconnect } from './helpers.js';

const config = {
  NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(40), ENCRYPTION_KEY: 'ab'.repeat(32), PUBLIC_URL: 'https://hub.example',
};
let server, base, engine, alice, bob;

const client = (cookie) => async (method, path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('json');
  return { status: res.status, body: json ? JSON.parse(text) : text, cookie: res.headers.get('set-cookie') };
};
const anon = (...args) => client()(...args);
const register = async (name) => {
  const res = await anon('POST', '/api/auth/register', { name, email: `${name}@example.com`, password: 'correct horse' });
  assert.equal(res.status, 201);
  return client(res.cookie.split(';')[0]);
};
let count = 0;
const newProject = async (as = alice, extra = {}) => {
  const res = await as('POST', '/api/projects', { name: `p${++count}`, repo: { fullName: 'acme/shop' }, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  await connect();
  engine = new DeploymentEngine({ driver: new SimulatedDriver({ stepMs: 0 }), secondMs: 1 });
  server = createApp({ config, engine, authLimit: 50 }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  [alice, bob] = await Promise.all([register('alice'), register('bob')]);
});
after(async () => {
  await engine.idle();
  server.closeAllConnections();
  server.close();
  await disconnect();
});

test('sessions: cookie flags, login, duplicate email, bad input', async () => {
  const login = await anon('POST', '/api/auth/login', { email: ' Alice@Example.com', password: 'correct horse' });
  assert.equal(login.status, 200);
  assert.match(login.cookie, /HttpOnly/);
  assert.match(login.cookie, /SameSite=Strict/);
  assert.ok(!JSON.stringify(login.body).includes('passwordHash'));
  assert.equal((await alice('GET', '/api/auth/me')).body.user.email, 'alice@example.com');
  assert.equal((await anon('POST', '/api/auth/login', { email: 'alice@example.com', password: 'wrong' })).status, 401);
  assert.equal((await anon('POST', '/api/auth/login', { email: { $ne: null }, password: 'x' })).status, 400);
  assert.equal((await anon('POST', '/api/auth/register', { name: 'a', email: 'ALICE@example.com', password: 'correct horse' })).status, 409);
  assert.equal((await anon('POST', '/api/auth/register', { name: 'a', email: 'c@example.com', password: 'short' })).status, 400);
  assert.equal((await anon('GET', '/api/projects')).status, 401);
  assert.equal((await client('deployhub_session=forged')('GET', '/api/projects')).status, 401);
  assert.equal((await anon('POST', '/api/auth/login', '{bad json')).status, 400);
});

test('projects: defaults, validation, and the secret is shown once and stored encrypted', async () => {
  const { project, webhook } = await newProject();
  assert.equal(project.repo.branch, 'main');
  assert.equal(project.health.path, '/health');
  assert.match(webhook.secret, /^[0-9a-f]{64}$/);
  assert.equal(webhook.url, `https://hub.example/api/webhooks/github/${project._id}`);
  const fetched = await alice('GET', `/api/projects/${project._id}`);
  assert.ok(!JSON.stringify(fetched.body).includes(webhook.secret));
  assert.equal(fetched.body.project.webhookSecret, undefined);
  const stored = await Project.findById(project._id).select('+webhookSecret');
  assert.ok(!stored.webhookSecret.includes(webhook.secret));

  const bad = (body) => alice('POST', '/api/projects', body).then((r) => r.status);
  assert.equal(await bad({ name: 'x', repo: { fullName: 'not a repo' } }), 400);
  assert.equal(await bad({ name: 'x', repo: { fullName: 'a/b' }, health: { maxAttempts: 1 } }), 400);
  assert.equal(await bad({ name: 'x', repo: { fullName: 'a/b' }, live: { slot: 'blue' } }), 400);
  assert.equal(await bad({ name: project.name, repo: { fullName: 'a/b' } }), 409);
});

test("users cannot reach each other's projects or deployments", async () => {
  const { project } = await newProject();
  const { body } = await alice('POST', `/api/projects/${project._id}/deployments`, {});
  const p = `/api/projects/${project._id}`;
  const d = `/api/deployments/${body.deployment._id}`;
  const attempts = await Promise.all([
    bob('GET', p), bob('DELETE', p), bob('POST', `${p}/deployments`, {}), bob('GET', `${p}/deployments`),
    bob('POST', `${p}/webhook-secret`), bob('GET', d), bob('GET', `${d}/events`), bob('POST', `${d}/redeploy`),
    bob('GET', '/api/projects/nonsense'),
  ]);
  assert.deepEqual(attempts.map((a) => a.status), Array(9).fill(404));
});

test('deploy, stream events, redeploy, history, stats and delete', async () => {
  const { project } = await newProject();
  const p = `/api/projects/${project._id}`;
  const first = (await alice('POST', `${p}/deployments`, {})).body.deployment;
  // The stream replays stored logs, follows live ones, and closes at the end.
  const stream = await alice('GET', `/api/deployments/${first._id}/events`);
  assert.match(stream.body, /Running tests/);
  assert.match(stream.body, /"status":"succeeded"/);
  assert.match(stream.body, /event: end/);
  const seqs = [...stream.body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
  const resumed = await alice('GET', `/api/deployments/${first._id}/events`, undefined, { 'Last-Event-ID': String(seqs.length - 1) });
  assert.equal([...resumed.body.matchAll(/^id: /gm)].length, 1);

  const bad = (await alice('POST', `${p}/deployments`, { scenario: 'unhealthy' })).body.deployment;
  await engine.idle();
  assert.equal((await alice('POST', `/api/deployments/${bad._id}/redeploy`)).status, 409);
  assert.equal((await alice('POST', `/api/deployments/${first._id}/redeploy`)).status, 202);
  await engine.idle();

  const page = await alice('GET', `${p}/deployments?limit=2`);
  assert.deepEqual(page.body.deployments.map((x) => x.version), [3, 2]);
  assert.equal(page.body.hasMore, true);
  assert.deepEqual((await alice('GET', `${p}/deployments?before=2`)).body.deployments.map((x) => x.version), [1]);

  const { stats } = (await alice('GET', p)).body;
  assert.equal(stats.finished, 3);
  assert.equal(stats.succeeded, 2);
  assert.equal(stats.rolledBack, 1);
  assert.equal(stats.driver, 'simulated');
  assert.equal(stats.successRate, 2 / 3);
  assert.ok(stats.avgDurationMs > 0);

  assert.equal((await alice('DELETE', p)).status, 204);
  assert.equal((await alice('GET', p)).status, 404);
});

test('GitHub webhook: signature, filtering, idempotency and secret rotation', async () => {
  const { project, webhook } = await newProject();
  const push = {
    ref: 'refs/heads/main', repository: { full_name: 'Acme/Shop' }, pusher: { name: 'dev' },
    head_commit: { id: 'a'.repeat(40), message: 'Add cart\n\ndetails', author: { name: 'Dev' } },
  };
  const send = (payload, { secret = webhook.secret, event = 'push', delivery = 'd-1', id = project._id } = {}) => {
    const body = JSON.stringify(payload);
    return anon('POST', `/api/webhooks/github/${id}`, body, {
      'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery,
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    });
  };
  assert.equal((await send(push, { secret: 'wrong' })).status, 401);
  assert.equal((await send(push, { id: '0'.repeat(24) })).status, 401);
  assert.equal((await anon('POST', `/api/webhooks/github/${project._id}`, push)).status, 401);
  assert.deepEqual((await send({}, { event: 'ping' })).body, { ok: true });
  assert.ok((await send({ ...push, ref: 'refs/heads/dev' })).body.ignored);
  assert.ok((await send({ ...push, repository: { full_name: 'other/repo' } })).body.ignored);
  assert.ok((await send({ ...push, deleted: true, head_commit: null })).body.ignored);

  // Simultaneous copies of one delivery create one deployment.
  const results = await Promise.all([send(push), send(push), send(push)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 202]);
  assert.equal(new Set(results.map((r) => r.body.deploymentId)).size, 1);
  await engine.idle();
  const { deployments } = (await alice('GET', `/api/projects/${project._id}/deployments`)).body;
  assert.equal(deployments.length, 1);
  assert.equal(deployments[0].status, 'succeeded');
  assert.equal(deployments[0].commit.message, 'Add cart');
  assert.match(deployments[0].imageUri, /acme\/shop:aaaaaaaaaaaa$/);

  const rotated = (await alice('POST', `/api/projects/${project._id}/webhook-secret`)).body.webhook.secret;
  assert.equal((await send(push, { delivery: 'd-2' })).status, 401);
  assert.equal((await send(push, { delivery: 'd-2', secret: rotated })).status, 202);
});

test('the app folder must stay inside the repository', async () => {
  assert.equal((await newProject()).project.appPath, '.');
  assert.equal((await newProject(alice, { appPath: 'services/web-app' })).project.appPath, 'services/web-app');
  for (const appPath of ['..', '../x', 'a/../b', '/etc', 'C:/x', 'a\\b', '--help', 'a//b', 'a/']) {
    const res = await alice('POST', '/api/projects', { name: `p${++count}`, repo: { fullName: 'acme/shop' }, appPath });
    assert.equal(res.status, 400, appPath);
  }
});

test('monitoring, breaking a live release on purpose, and logs', async () => {
  const { project } = await newProject();
  const p = `/api/projects/${project._id}`;
  assert.equal(project.autoRecover, true);
  assert.equal((await alice('POST', `${p}/break`)).status, 409, 'nothing is live');
  assert.equal((await alice('GET', `${p}/monitoring`)).body.live, false);

  for (const scenario of ['healthy', 'unhealthy']) await alice('POST', `${p}/deployments`, { scenario });
  await engine.idle();
  const { body } = await alice('GET', `${p}/monitoring`);
  assert.equal(body.live, true);
  assert.equal(body.hasLogs, false);
  assert.equal((await alice('GET', `${p}/logs`)).status, 409);
  assert.equal((await alice('POST', `${p}/break`)).status, 202);
  for (const path of ['monitoring', 'logs']) assert.equal((await bob('GET', `${p}/${path}`)).status, 404);
  assert.equal((await bob('POST', `${p}/break`)).status, 404);
});

test('auth endpoints are rate limited', async () => {
  const limited = createApp({ config, engine, authLimit: 2 }).listen(0);
  await new Promise((resolve) => limited.once('listening', resolve));
  const attempt = () => fetch(`http://127.0.0.1:${limited.address().port}/api/auth/login`, { method: 'POST' }).then((r) => r.status);
  assert.deepEqual([await attempt(), await attempt(), await attempt()], [400, 400, 429]);
  limited.closeAllConnections();
  limited.close();
});
