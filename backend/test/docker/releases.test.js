import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Project } from '../../src/models/index.js';
import { connect, disconnect, messages } from '../helpers.js';
import { docker, setup } from './setup.js';

let hub;
before(async () => { await connect(); hub = await setup(); });
after(async () => { await hub?.cleanUp(); await disconnect(); });

// These tests build on each other: each release replaces the one before it.

test('the first release goes live in blue', async () => {
  const d = await hub.deploy();
  assert.equal(d.status, 'succeeded', (await messages(d)).join('\n'));
  assert.equal(d.commit.sha, hub.head());
  assert.equal(d.commit.message, 'First version');
  assert.equal(await hub.visit(), hub.head());
  assert.deepEqual(hub.slots(), ['blue']);
  assert.equal(d.traffic?.requests, undefined, 'there is no earlier release to keep available');
});

test('a new commit replaces it without a failed request', async () => {
  const sha = hub.commit('Second version');
  const d = await hub.deploy();
  assert.equal(d.status, 'succeeded', (await messages(d)).join('\n'));
  assert.equal(await hub.visit(), sha);
  assert.deepEqual(hub.slots(), ['green']);
  assert.ok(d.traffic.requests > 20, `only ${d.traffic.requests} requests`);
  assert.equal(d.traffic.failed, 0);
});

test('an earlier version can be deployed again from its image, and a given commit is the one built', async () => {
  const first = hub.head();
  const newest = hub.commit('Third version');
  const pinned = await hub.deploy('healthy', { commit: { sha: first } });
  assert.equal(pinned.status, 'succeeded', (await messages(pinned)).join('\n'));
  assert.equal(await hub.visit(), first);
  await hub.deploy();
  assert.equal(await hub.visit(), newest);

  const again = await hub.deploy('healthy', { trigger: 'redeploy', imageUri: pinned.imageUri, commit: pinned.commit });
  assert.equal(again.status, 'succeeded');
  assert.equal(await hub.visit(), first);
  assert.ok(!again.stages.some((s) => s.status === 'building'));
});

test('a proxy that was removed by hand comes back serving the live version', async () => {
  docker('rm', '-f', `deployhub-${hub.project._id}-proxy`);
  const d = await hub.deploy('unhealthy');
  assert.equal(d.status, 'rolled_back');
  assert.notEqual(await hub.visit(), '');
  assert.equal((await fetch(await hub.driver.url(hub.project))).status, 200);
});

test('containers run without privileges and are reachable from this computer only', async () => {
  const { slot } = await hub.live();
  const [info] = JSON.parse(docker('inspect', `deployhub-${hub.project._id}-${slot}`));
  assert.equal(info.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(info.HostConfig.CapDrop, ['ALL']);
  const [proxy] = JSON.parse(docker('inspect', `deployhub-${hub.project._id}-proxy`));
  for (const { NetworkSettings } of [info, proxy]) {
    for (const bindings of Object.values(NetworkSettings.Ports)) for (const b of bindings ?? []) assert.equal(b.HostIp, '127.0.0.1');
  }
});

test('deleting a project removes its containers, network and images', async () => {
  assert.notEqual(hub.leftovers(), '');
  await hub.driver.destroy(await Project.findById(hub.project._id));
  assert.equal(hub.leftovers(), '');
  assert.equal(await hub.driver.url(hub.project), null);
  await hub.driver.destroy(hub.project); // nothing left: must not fail
});
