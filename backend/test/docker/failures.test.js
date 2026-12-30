import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Deployment, Project } from '../../src/models/index.js';
import { connect, disconnect, messages, reload } from '../helpers.js';
import { setup } from './setup.js';

let hub, good;
before(async () => {
  await connect();
  hub = await setup();
  good = await hub.deploy();
  assert.equal(good.status, 'succeeded', (await messages(good)).join('\n'));
});
after(async () => { await hub?.cleanUp(); await disconnect(); });

const stillServing = async () => {
  assert.equal(await hub.visit(), good.commit.sha);
  assert.equal((await hub.live()).version, good.version);
  assert.deepEqual(hub.slots(), ['blue']);
};

test('a failed build starts nothing', async () => {
  hub.commit('Broken build');
  const d = await hub.deploy('build_failure');
  assert.equal(d.status, 'failed');
  assert.equal(d.failure.stage, 'building');
  assert.match(d.failure.reason, /^Docker could not build the image: .*demo-broken-build.*$/);
  await stillServing();
});

test('an unhealthy version never receives traffic', async () => {
  const d = await hub.deploy('unhealthy');
  assert.equal(d.status, 'rolled_back');
  assert.equal(d.failure.stage, 'validating');
  assert.equal(d.trafficSwitched, false);
  assert.equal(d.traffic.failed, 0);
  assert.match((await messages(d)).join('\n'), /Last output of the failed container:\nlistening on 3001/);
  await stillServing();
});

test('a version killed under traffic is rolled back, and the outage is measured', async () => {
  const d = await hub.deploy('crash_after_switch');
  assert.equal(d.status, 'rolled_back');
  assert.equal(d.failure.stage, 'baking');
  assert.equal(d.trafficSwitched, true);
  assert.ok(d.traffic.failed > 0, 'visitors must notice a killed container');
  assert.ok(d.traffic.longestOutageMs > 500 && d.traffic.longestOutageMs < 15_000, `${d.traffic.longestOutageMs} ms`);
  await stillServing();
});

test('an app folder that is missing is reported', async () => {
  await Project.updateOne({ _id: hub.project._id }, { appPath: 'nowhere' });
  const d = await hub.deploy();
  await Project.updateOne({ _id: hub.project._id }, { appPath: 'app' });
  assert.equal(d.status, 'failed');
  assert.match(d.failure.reason, /no folder "nowhere"/);
  await stillServing();
});

test('a release interrupted while live is rolled back at startup', async () => {
  // Leave the state a power cut during baking would leave: green running and receiving traffic.
  const project = await Project.findById(hub.project._id);
  const sha = hub.commit('Interrupted');
  const d = await Deployment.create({
    project: project._id, version: 90, trigger: 'manual', driver: 'docker', status: 'baking', active: true,
    slot: 'green', trafficSwitched: true, startedAt: new Date(),
  });
  const ctx = { project, deployment: d, slot: 'green', previous: project.live.toObject(), log: async () => {} };
  ctx.imageUri = (await hub.driver.build(ctx)).imageUri;
  await hub.driver.deployCandidate(ctx);
  await hub.driver.switchTraffic(ctx);
  assert.deepEqual(hub.slots(), ['blue', 'green']);
  for (let i = 0; i < 50 && await hub.visit() !== sha; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await hub.visit(), sha);

  await hub.engine.recover();
  assert.equal((await reload(d)).status, 'rolled_back');
  await stillServing();
});
