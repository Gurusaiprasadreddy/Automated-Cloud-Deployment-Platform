import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { AwsDriver } from '../src/deployment-engine/drivers/aws.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { Build, Project } from '../src/models/index.js';
import { FakeAws, sha, target } from './fake-aws.js';
import { connect, disconnect } from './helpers.js';

const config = { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(40), ENCRYPTION_KEY: 'ab'.repeat(32), PUBLIC_URL: 'https://hub.example' };
const aws = new FakeAws();
let server, base, engine, cookie;

const call = async (method, path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.get('set-cookie') };
};

before(async () => {
  await connect();
  engine = new DeploymentEngine({ driver: new AwsDriver({ createClients: aws.createClients, pollMs: 1 }), secondMs: 1 });
  server = createApp({ config, engine, authLimit: 50 }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await engine.idle();
  server.closeAllConnections();
  server.close();
  await disconnect();
});

test('AWS mode: first account only, target checks, and push to release', async () => {
  const first = await call('POST', '/api/auth/register', { name: 'a', email: 'a@example.com', password: 'correct horse' });
  assert.equal(first.status, 201);
  assert.equal((await call('POST', '/api/auth/register', { name: 'b', email: 'b@example.com', password: 'correct horse' })).status, 403);
  cookie = first.cookie.split(';')[0];
  assert.equal((await call('GET', '/api/meta')).body.driver, 'aws');

  const create = (name) => call('POST', '/api/projects', { name, repo: { fullName: 'acme/shop' } }).then((r) => r.body);
  const { project, webhook } = await create('one');
  assert.equal(project.health.bakeSeconds, 120);
  assert.equal(project.aws, null);
  assert.equal(project.autoDeploy, true);
  const p = `/api/projects/${project._id}`;
  assert.equal((await call('POST', `${p}/deployments`, {})).status, 409, 'no target yet');

  assert.equal((await call('PUT', `${p}/aws`, { ...target, listener_rule_arn: 'arn:aws:iam::123456789012:role/admin' })).status, 400);
  assert.equal((await call('PUT', `${p}/aws`, { ...target, services: { blue: 'only-blue' } })).status, 400);
  // Simulated leftovers disappear, and unknown Terraform fields are ignored.
  await Project.updateOne({ _id: project._id }, { live: { driver: 'simulated', slot: 'green', version: 7 } });
  const saved = await call('PUT', `${p}/aws`, target);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.project.aws.cluster, 'deployhub-dev');
  assert.equal((await Project.findById(project._id)).live?.slot, undefined);

  const other = await create('two');
  assert.equal((await call('PUT', `/api/projects/${other.project._id}/aws`, target)).status, 409, 'a target belongs to one project');

  const send = (event, payload, id) => {
    const body = JSON.stringify({ repository: { full_name: 'acme/shop' }, ...payload });
    return call('POST', `/api/webhooks/github/${project._id}`, body, {
      'X-GitHub-Event': event, 'X-GitHub-Delivery': id,
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', webhook.secret).update(body).digest('hex')}`,
    });
  };
  const run = (extra) => ({ action: 'completed', workflow_run: {
    event: 'push', head_branch: 'main', head_sha: sha(1), path: '.github/workflows/build.yml', conclusion: 'success', html_url: 'https://github.com/run/1', ...extra,
  } });
  for (const [i, extra] of [{ event: 'pull_request' }, { head_branch: 'dev' }, { path: '.github/workflows/lint.yml' }].entries()) {
    assert.ok((await send('workflow_run', run({ ...extra, conclusion: 'failure' }), `skip-${i}`)).body.ignored);
  }
  assert.equal(await Build.countDocuments(), 0);

  // A failed attempt followed by a successful re-run.
  await send('workflow_run', run({ conclusion: 'failure' }), 'r1');
  await send('workflow_run', run(), 'r2');
  assert.equal((await Build.findOne()).conclusion, 'success');
  aws.publish(sha(1));

  const push = await send('push', { ref: 'refs/heads/main', head_commit: { id: sha(1), message: 'Go' } }, 'p1');
  assert.equal(push.status, 202);
  await engine.idle();
  const { deployment } = (await call('GET', `/api/deployments/${push.body.deploymentId}`)).body;
  assert.equal(deployment.status, 'succeeded', deployment.failure?.reason);
  assert.equal(aws.image('blue'), sha(1));
});
