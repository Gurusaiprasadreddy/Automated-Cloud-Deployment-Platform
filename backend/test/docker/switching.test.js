import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DockerDriver } from '../../src/deployment-engine/drivers/docker.js';
import { docker } from './setup.js';

const driver = new DockerDriver();
const project = { _id: randomBytes(12).toString('hex'), containerPort: 80 };
const ctx = (slot) => ({ project, deployment: { version: 1 }, slot, imageUri: 'nginx:stable-alpine', previous: null, log: async () => {} });
after(() => driver.destroy(project));

// Browsers and load balancers reuse connections. The engine's own downtime probe does not, so it cannot see this.
test('visitors who reuse their connections lose no request when traffic is switched', async () => {
  await driver.deployCandidate(ctx('blue')); // creates the proxy and the network
  const base = `deployhub-${project._id}`;
  docker('rm', '-f', `${base}-blue`);
  // nginx stands in for the app, and needs a writable file system.
  for (const slot of ['blue', 'green']) docker('run', '-d', '--name', `${base}-${slot}`, '--label', `deployhub.project=${project._id}`, '--network', base, 'nginx:stable-alpine');
  await driver.switchTraffic(ctx('blue'));

  const url = await driver.url(project);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });
  const results = {};
  const open = new Set();
  const timer = setInterval(() => {
    for (let i = 0; i < 3; i++) {
      const request = new Promise((resolve) => {
        http.get(url, { agent }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', (err) => resolve(err.code));
      }).then((result) => { results[result] = (results[result] ?? 0) + 1; open.delete(request); });
      open.add(request);
    }
  }, 10);
  for (let i = 0; i < 25; i++) {
    await driver.switchTraffic(ctx(i % 2 ? 'blue' : 'green'));
    await sleep(200);
  }
  clearInterval(timer);
  await Promise.all(open);
  agent.destroy();
  assert.deepEqual(Object.keys(results), ['200'], JSON.stringify(results));
  assert.ok(results[200] > 500);
});
