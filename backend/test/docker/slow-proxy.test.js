import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { DockerDriver } from '../../src/deployment-engine/drivers/docker.js';
import { docker } from './setup.js';

// nginx that needs two seconds to start. DeployHub used to reload it before it was ready.
const slowImage = `deployhub-test-slow-proxy:${randomBytes(4).toString('hex')}`;
const DOCKERFILE = `FROM nginx:stable-alpine
RUN printf '#!/bin/sh\\nsleep 2\\n' > /docker-entrypoint.d/00-slow.sh && chmod +x /docker-entrypoint.d/00-slow.sh
`;
const driver = new DockerDriver({ proxyImage: slowImage });
const project = { _id: randomBytes(12).toString('hex'), containerPort: 80 };
const ctx = { project, deployment: { version: 1 }, slot: 'blue', imageUri: 'nginx:stable-alpine', previous: null, log: async () => {} };
const slot = async () => (await fetch(`${await driver.url(project)}/.deployhub/slot`)).text();

before(() => execFileSync('docker', ['build', '-q', '-t', slowImage, '-'], { input: DOCKERFILE }));
after(async () => {
  await driver.destroy(project);
  docker('rmi', '-f', slowImage);
});

test('a new proxy is given time to start', async () => {
  await driver.deployCandidate(ctx);
  assert.equal(await slot(), 'none');
});

test('a proxy that was stopped is given time to start again', async () => {
  docker('stop', '-t', '1', `deployhub-${project._id}-proxy`);
  await driver.deployCandidate(ctx);
  await driver.switchTraffic(ctx);
  assert.equal(await slot(), 'blue');
});

test('a stopped proxy whose port was taken gets another port', async (t) => {
  const proxy = `deployhub-${project._id}-proxy`;
  const thief = `deployhub-test-thief-${randomBytes(4).toString('hex')}`;
  const before = new URL(await driver.url(project)).port;
  docker('stop', '-t', '1', proxy);
  // Another test may have been faster. Either way the port is taken.
  t.after(() => { try { docker('rm', '-f', thief); } catch { /* it never started */ } });
  try { docker('run', '-d', '--name', thief, '-p', `127.0.0.1:${before}:80`, 'nginx:stable-alpine'); } catch { /* taken already */ }

  await driver.deployCandidate({ ...ctx, slot: 'green', previous: { slot: 'blue' } });
  assert.notEqual(new URL(await driver.url(project)).port, before);
  assert.equal(await slot(), 'blue', 'the live version keeps the traffic');
});
