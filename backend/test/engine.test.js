import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SimulatedDriver } from '../src/deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { Deployment, Project } from '../src/models/index.js';
import { connect, createProject, disconnect, messages, reload } from './helpers.js';

before(connect);
after(disconnect);

/** Records which calls the engine makes and which slot would be receiving traffic. */
class RecordingDriver extends SimulatedDriver {
  calls = [];
  traffic = null;
  constructor() { super({ stepMs: 0 }); }
  async build(ctx) { this.calls.push('build'); return super.build(ctx); }
  async deployCandidate(ctx) { this.calls.push(`deploy:${ctx.slot}`); return super.deployCandidate(ctx); }
  async switchTraffic(ctx) { this.calls.push(`switch:${ctx.slot}`); this.traffic = ctx.slot; }
  async rollback(ctx) { this.calls.push(`rollback:${ctx.slot}`); this.traffic = ctx.previous?.slot ?? null; }
  async retire(ctx) { this.calls.push(`retire:${ctx.previous?.slot ?? 'none'}`); }
}

const setup = async (options = {}) => {
  const driver = options.driver ?? new RecordingDriver();
  const engine = new DeploymentEngine({ driver, secondMs: 1, ...options });
  const project = await createProject();
  const deploy = async (scenario = 'healthy', extra = {}) => {
    const d = await engine.enqueue(project._id, { trigger: 'manual', scenario, ...extra });
    await engine.idle();
    return reload(d);
  };
  return { driver, engine, project, deploy, live: async () => (await Project.findById(project._id)).live };
};

test('healthy releases alternate between blue and green', async () => {
  const { driver, deploy, live } = await setup();
  const first = await deploy();
  assert.equal(first.status, 'succeeded');
  assert.equal(first.active, false);
  assert.deepEqual(first.stages.map((s) => s.status),
    ['queued', 'building', 'deploying', 'validating', 'switching', 'baking', 'succeeded']);
  assert.equal((await live()).slot, 'blue');

  const second = await deploy();
  assert.equal(second.status, 'succeeded');
  assert.equal((await live()).slot, 'green');
  assert.equal((await live()).version, 2);
  assert.equal(driver.traffic, 'green');
  assert.equal(driver.calls.at(-1), 'retire:blue');
});

test('an unhealthy candidate never receives traffic', async () => {
  const { driver, deploy, live } = await setup();
  await deploy();
  driver.calls.length = 0;
  const bad = await deploy('unhealthy');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(bad.trafficSwitched, false);
  assert.equal(bad.failure.stage, 'validating');
  assert.deepEqual(driver.calls, ['build', 'deploy:green', 'rollback:green']);
  assert.equal(driver.traffic, 'blue');
  assert.equal((await live()).version, 1);
});

test('a crash after the switch sends traffic back to the previous release', async () => {
  const { driver, deploy, live } = await setup();
  await deploy();
  const bad = await deploy('crash_after_switch');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(bad.trafficSwitched, true);
  assert.equal(bad.failure.stage, 'baking');
  assert.ok(bad.rollbackDurationMs >= 0);
  assert.equal(driver.traffic, 'blue');
  assert.equal((await live()).version, 1);
  // The project still works afterwards.
  assert.equal((await deploy()).status, 'succeeded');
  assert.equal(driver.traffic, 'green');
});

test('a build failure starts no tasks', async () => {
  const { driver, deploy } = await setup();
  const bad = await deploy('build_failure');
  assert.equal(bad.status, 'failed');
  assert.equal(bad.failure.stage, 'building');
  assert.deepEqual(driver.calls, ['build']);
});

test('a first release that is unhealthy fails, because there is nothing to roll back to', async () => {
  const { driver, deploy, live } = await setup();
  assert.equal((await deploy('unhealthy')).status, 'failed');
  assert.equal(driver.traffic, null);
  assert.equal((await live())?.version, undefined);
});

test('a redeploy reuses the image and skips the build', async () => {
  const { driver, deploy } = await setup();
  const first = await deploy();
  await deploy();
  driver.calls.length = 0;
  const again = await deploy('healthy', { trigger: 'redeploy', imageUri: first.imageUri, sourceVersion: 1 });
  assert.equal(again.status, 'succeeded');
  assert.equal(again.imageUri, first.imageUri);
  assert.ok(!driver.calls.includes('build'));
});

test('deployments of one project run one at a time, in order', async () => {
  const { engine, project } = await setup();
  await Promise.all(Array.from({ length: 5 }, () => engine.enqueue(project._id, { trigger: 'manual', scenario: 'healthy' })));
  await engine.idle();
  const all = await Deployment.find({ project: project._id }).sort({ version: 1 });
  assert.deepEqual(all.map((d) => d.status), Array(5).fill('succeeded'));
  for (let i = 1; i < all.length; i++) assert.ok(all[i].startedAt >= all[i - 1].finishedAt);
});

test('a failed traffic switch is rolled back', async () => {
  const driver = new RecordingDriver();
  const { deploy } = await setup({ driver });
  await deploy();
  const original = driver.switchTraffic;
  driver.switchTraffic = async () => { throw new Error('listener update refused'); };
  const bad = await deploy();
  driver.switchTraffic = original;
  assert.equal(bad.status, 'rolled_back');
  assert.match(bad.failure.reason, /listener update refused/);
  assert.equal(driver.traffic, 'blue');
});

test('a failing rollback is reported as failed', async () => {
  const driver = new RecordingDriver();
  const { deploy } = await setup({ driver });
  await deploy();
  driver.rollback = async () => { throw new Error('access denied'); };
  const bad = await deploy('unhealthy');
  assert.equal(bad.status, 'failed');
  assert.match(bad.failure.reason, /Rollback also failed: access denied/);
});

test('trouble stopping the old release does not fail the new one', async () => {
  const driver = new RecordingDriver();
  const { deploy } = await setup({ driver });
  driver.retire = async () => { throw new Error('throttled'); };
  const d = await deploy();
  assert.equal(d.status, 'succeeded');
  assert.ok((await messages(d)).some((m) => m.includes('throttled')));
});

test('a hung driver call times out and rolls back', async () => {
  const driver = new RecordingDriver();
  const { deploy } = await setup({ driver, stepTimeoutMs: 400 });
  await deploy();
  driver.deployCandidate = () => new Promise(() => {});
  const bad = await deploy();
  assert.equal(bad.status, 'rolled_back');
  assert.match(bad.failure.reason, /Timed out during deploying/);
});

test('restart recovery rolls back interrupted releases, keeps promoted ones and resumes the queue', async () => {
  const { driver, engine, project, deploy, live } = await setup();
  const v1 = await deploy();
  const base = { project: project._id, trigger: 'manual', driver: 'simulated', scenario: 'healthy' };
  const stuck = await Deployment.create({ ...base, version: 2, status: 'baking', active: true, slot: 'green', imageUri: 'x', trafficSwitched: true, startedAt: new Date() });
  const queued = await Deployment.create({ ...base, version: 3, status: 'queued' });
  driver.traffic = 'green';

  await engine.recover();
  assert.equal((await reload(stuck)).status, 'rolled_back');
  await engine.idle();
  assert.equal((await reload(queued)).status, 'succeeded');
  assert.equal((await live()).version, 3);

  // Crash between promotion and the final status write.
  await Deployment.updateOne({ _id: queued._id }, { active: true, status: 'baking' });
  await engine.recover();
  assert.equal((await reload(queued)).status, 'succeeded');
  assert.equal((await reload(v1)).status, 'succeeded');
});

test('the database refuses a second running deployment for a project', async () => {
  const project = await createProject();
  const base = { project: project._id, trigger: 'manual', driver: 'simulated', active: true, status: 'building' };
  await Deployment.create({ ...base, version: 1 });
  await assert.rejects(Deployment.create({ ...base, version: 2 }), { code: 11000 });
});
