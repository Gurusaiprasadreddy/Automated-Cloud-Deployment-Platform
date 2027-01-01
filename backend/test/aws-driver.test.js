import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AwsDriver } from '../src/deployment-engine/drivers/aws.js';
import { SimulatedDriver } from '../src/deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { Build, Deployment, Project } from '../src/models/index.js';
import { FakeAws, awsFields, sha } from './fake-aws.js';
import { connect, createProject, disconnect, messages, reload } from './helpers.js';

before(connect);
after(disconnect);

const setup = async (options = {}) => {
  await Project.deleteMany({}); // the AWS target is unique
  const aws = new FakeAws();
  const engine = new DeploymentEngine({ driver: new AwsDriver({ createClients: aws.createClients, pollMs: 1 }), secondMs: 1, ...options });
  const project = await createProject({ aws: awsFields });
  const start = (tag) => engine.enqueue(project._id, { trigger: 'push', ...(tag && { commit: { sha: tag } }) });
  const deploy = async (tag, behaviour) => {
    if (behaviour) aws.publish(tag, behaviour);
    const d = await start(tag);
    await engine.idle();
    return reload(d);
  };
  return { aws, engine, project, start, deploy, live: async () => (await Project.findById(project._id)).live };
};

test('releases alternate between slots and stop the old one', async () => {
  const { aws, deploy, live } = await setup();
  const first = await deploy(sha(1), 'healthy');
  assert.equal(first.status, 'succeeded', first.failure?.reason);
  assert.equal(first.driver, 'aws');
  assert.equal(aws.region, 'ap-south-1');
  assert.deepEqual(aws.weights, { blue: 100, green: 0 });

  aws.watch = true;
  const second = await deploy(sha(2), 'healthy');
  assert.equal(second.status, 'succeeded', second.failure?.reason);
  assert.deepEqual(aws.weights, { blue: 0, green: 100 });
  assert.equal(aws.image('green'), sha(2));
  assert.equal(aws.services.blue.desired, 0);
  assert.equal((await live()).slot, 'green');
  assert.deepEqual(aws.outage, [], 'the slot with traffic always had a healthy task');
});

test('new versions keep the task count and the settings of the running one', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  aws.services.blue.desired = 3;
  await deploy(sha(2), 'healthy');
  assert.equal(aws.services.green.desired, 3);
  const created = aws.revisions.at(-1);
  assert.equal(created.cpu, '256');
  assert.deepEqual(created.containerDefinitions[0].environment, [{ name: 'PORT', value: '3000' }]);
});

test('an unhealthy version never receives traffic', async () => {
  const { aws, deploy, live } = await setup();
  await deploy(sha(1), 'healthy');
  aws.watch = true;
  aws.calls.length = 0;
  const bad = await deploy(sha(2), 'unhealthy');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(bad.failure.stage, 'validating');
  assert.equal(bad.trafficSwitched, false);
  assert.deepEqual(aws.weights, { blue: 100, green: 0 });
  assert.equal(aws.services.green.desired, 0);
  assert.equal((await live()).version, 1);
  assert.deepEqual(aws.outage, []);
  assert.ok((await messages(bad)).some((m) => m.includes('[503]')), 'the reason from AWS is logged');
});

test('a version that breaks under traffic is rolled back', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  const bad = await deploy(sha(2), 'crash');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(bad.failure.stage, 'baking');
  assert.equal(bad.trafficSwitched, true);
  assert.deepEqual(aws.weights, { blue: 100, green: 0 });
  assert.equal(aws.services.blue.desired, 1);
  assert.equal(aws.services.green.desired, 0);
  // Users must be moved back before the broken tasks are stopped.
  assert.ok(aws.calls.lastIndexOf('ModifyRule') < aws.calls.lastIndexOf('UpdateService'));
});

test('a version whose tasks exit under traffic is rolled back', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  const bad = await deploy(sha(2), 'exit');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(bad.failure.stage, 'baking');
  assert.equal(aws.traffic(), 'blue');
  assert.ok((await messages(bad)).some((m) => m.includes('no tasks are registered')));
});

test('when no task works any more, one check is enough to roll back', async () => {
  const { aws, project, deploy } = await setup();
  await Project.updateOne({ _id: project._id }, { 'health.unhealthyThreshold': 3, 'health.bakeSeconds': 10 });
  await deploy(sha(1), 'healthy');
  for (const behaviour of ['crash', 'exit']) {
    const bad = await deploy(sha(behaviour.length), behaviour);
    assert.equal(bad.status, 'rolled_back');
    assert.match(bad.failure.reason, /stopped working after receiving traffic/);
    assert.equal((await messages(bad)).filter((m) => m.startsWith('Live check failed')).length, 1);
    assert.equal(aws.traffic(), 'blue');
  }
});

test('automatic scaling follows the traffic and never starts a task in the idle slot', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  assert.deepEqual(aws.scaling, { blue: { min: 1, on: true }, green: { min: 0, on: false } });
  await deploy(sha(2), 'healthy');
  assert.deepEqual(aws.scaling, { blue: { min: 0, on: false }, green: { min: 1, on: true } });
  assert.equal(aws.services.blue.desired, 0);

  aws.services.green.desired = 3; // scaled up by AWS
  const bad = await deploy(sha(3), 'crash');
  assert.equal(bad.status, 'rolled_back');
  assert.deepEqual(aws.scaling, { blue: { min: 0, on: false }, green: { min: 1, on: true } });
  assert.deepEqual([aws.services.blue.desired, aws.services.green.desired], [0, 3]);
});

test('tasks added by automatic scaling while the release is watched do not count as broken', async () => {
  const { aws, deploy } = await setup();
  aws.onSwitch = () => { aws.starting = 2; };
  const d = await deploy(sha(1), 'healthy');
  assert.equal(d.status, 'succeeded', d.failure?.reason);
});

test('a release does not depend on automatic scaling', async () => {
  const { aws, project, deploy } = await setup();
  aws.fail = { RegisterScalableTarget: Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }) };
  const d = await deploy(sha(1), 'healthy');
  assert.equal(d.status, 'succeeded', d.failure?.reason);
  assert.ok((await messages(d)).some((m) => m.includes('Could not turn automatic scaling on')));

  await Project.updateOne({ _id: project._id }, { $unset: { 'aws.maxTasks': 1 } });
  aws.calls.length = 0;
  assert.equal((await deploy(sha(2), 'healthy')).status, 'succeeded');
  assert.ok(!aws.calls.includes('RegisterScalableTarget'), 'not used when Terraform created none');
});

test('tasks that cannot start are reported with the reason from ECS', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  const bad = await deploy(sha(2), 'no-start');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(bad.failure.stage, 'deploying');
  assert.match(bad.failure.reason, /circuit breaker/);
  assert.equal(aws.traffic(), 'blue');
});

test('a release started by Terraform is adopted instead of replaced in place', async () => {
  const { aws, deploy, live } = await setup();
  aws.publish(sha(9), 'healthy');
  aws.revisions[0].containerDefinitions[0].image = `${awsFields.repositoryUrl}:${sha(9)}`;
  aws.services.blue.desired = 1;
  aws.watch = true;

  const bad = await deploy(sha(1), 'unhealthy');
  assert.equal(bad.slot, 'green');
  assert.equal(bad.status, 'rolled_back');
  assert.equal(aws.services.blue.desired, 1);
  assert.equal((await live()).version, 0);

  assert.equal((await deploy(sha(2), 'healthy')).status, 'succeeded');
  assert.equal(aws.traffic(), 'green');
  assert.deepEqual(aws.outage, []);
});

test('the build step waits for the image, and stops early when the build fails', async () => {
  const { aws, engine, project, start } = await setup();
  const waiting = await start(sha(1));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await reload(waiting)).status, 'building');
  aws.publish(sha(1));
  await engine.idle();
  assert.equal((await reload(waiting)).status, 'succeeded');

  await Build.create({ project: project._id, sha: sha(2), conclusion: 'failure', url: 'https://github.com/run/2' });
  const failed = await start(sha(2));
  await Build.create({ project: project._id, sha: sha(3), conclusion: 'success', url: 'https://github.com/run/3' });
  const unpublished = await start(sha(3));
  await engine.idle();
  assert.match((await reload(failed)).failure.reason, /ended with "failure": https:\/\/github.com\/run\/2/);
  assert.match((await reload(unpublished)).failure.reason, /published no image/);
  assert.equal(aws.image('blue'), sha(1), 'failed builds change nothing on AWS');
});

test('a manual deployment uses the newest published commit', async () => {
  const { aws, deploy } = await setup();
  aws.publish(sha(1));
  aws.publish(sha(2));
  aws.publish('latest');
  const d = await deploy();
  assert.equal(d.status, 'succeeded', d.failure?.reason);
  assert.ok(d.imageUri.endsWith(sha(2)));
  assert.equal(d.commit.sha, sha(2), 'the history shows which commit it was');
});

test('AWS errors roll back and are shown', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  aws.fail = { RegisterTaskDefinition: Object.assign(new Error('not authorized to perform ecs:RegisterTaskDefinition'), { name: 'AccessDeniedException' }) };
  const bad = await deploy(sha(2), 'healthy');
  assert.equal(bad.status, 'rolled_back');
  assert.match(bad.failure.reason, /not authorized/);
  assert.equal(aws.traffic(), 'blue');
});

test('traffic never moves to a slot that still runs an older version', async () => {
  const { aws, deploy } = await setup();
  for (const n of [1, 2, 3]) {
    const d = await deploy(sha(n), 'healthy');
    assert.equal(d.status, 'succeeded', d.failure?.reason);
  }
  assert.deepEqual(aws.mixed, []);
});

test('losing the connection to AWS does not count as a broken release', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  aws.onSwitch = () => {
    aws.offline = true;
    setTimeout(() => { aws.offline = false; }, 100);
  };
  const d = await deploy(sha(2), 'healthy');
  assert.equal(d.status, 'succeeded', d.failure?.reason);
  assert.equal(aws.traffic(), 'green');
  const lines = await messages(d);
  assert.equal(lines.filter((m) => m.includes('Cannot reach')).length, 1, 'reported once, not at every attempt');
  assert.ok(lines.some((m) => m.includes('Connected again')));
});

test('a rollback keeps trying until AWS can be reached', async () => {
  const { aws, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  const respond = aws.healthy.bind(aws);
  aws.onSwitch = () => {
    aws.onSwitch = null;
    aws.healthy = (slot) => {
      // The first failed check starts the rollback. The connection breaks right then.
      if (slot === 'green' && (aws.failed = (aws.failed ?? 0) + 1) === 1) {
        setImmediate(() => { aws.offline = true; });
        setTimeout(() => { aws.offline = false; }, 100);
      }
      return respond(slot);
    };
  };
  const bad = await deploy(sha(2), 'crash');
  assert.equal(bad.status, 'rolled_back', bad.failure?.reason);
  assert.deepEqual(aws.weights, { blue: 100, green: 0 });
  assert.equal(aws.services.green.desired, 0);
  assert.ok((await messages(bad)).some((m) => m.includes('Cannot reach')));
});

test('stopping DeployHub while AWS cannot be reached leaves the rollback for the next start', async () => {
  const { aws, engine, project, start } = await setup();
  aws.publish(sha(1));
  await start(sha(1));
  await engine.idle();
  aws.publish(sha(2));
  const offline = new Promise((resolve) => { aws.onSwitch = () => { aws.offline = true; resolve(); }; });
  const d = await start(sha(2));
  await offline;
  await engine.stop();
  assert.equal((await reload(d)).active, true);

  Object.assign(aws, { offline: false, onSwitch: null });
  await new DeploymentEngine({ driver: engine.driver, secondMs: 1 }).recover();
  assert.equal((await reload(d)).status, 'rolled_back');
  assert.equal(aws.traffic(), 'blue');
  assert.equal((await Project.findById(project._id)).live.version, 1);
});

test('a step that times out stops calling AWS', async () => {
  const { aws, engine, start } = await setup({ stepTimeoutMs: 150 });
  const d = await start(sha(1)); // never published
  await engine.idle();
  assert.match((await reload(d)).failure.reason, /Timed out during building/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const calls = aws.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(aws.calls.length, calls);
});

test('an interrupted release is rolled back after a restart', async () => {
  const { aws, engine, project, deploy } = await setup();
  await deploy(sha(1), 'healthy');
  aws.publish(sha(2));
  aws.services.green = { desired: 1, revision: 1 };
  aws.weights = { blue: 0, green: 100 };
  const stuck = await Deployment.create({
    project: project._id, version: 2, trigger: 'push', driver: 'aws', status: 'baking', active: true, slot: 'green',
    imageUri: 'x', trafficSwitched: true, startedAt: new Date(),
  });
  await engine.recover();
  assert.equal((await reload(stuck)).status, 'rolled_back');
  assert.deepEqual(aws.weights, { blue: 100, green: 0 });
  assert.equal(aws.services.green.desired, 0);
});

test('switching drivers ignores the other driver\'s releases', async () => {
  const { aws, engine, project, deploy } = await setup();
  const simulated = new DeploymentEngine({ driver: new SimulatedDriver({ stepMs: 0 }), secondMs: 1 });
  await simulated.enqueue(project._id, { trigger: 'manual', scenario: 'healthy' });
  await simulated.idle();
  const queued = await Deployment.create({ project: project._id, version: 50, trigger: 'manual', driver: 'simulated', status: 'queued' });
  await engine.recover();
  assert.equal((await reload(queued)).status, 'failed');

  const d = await deploy(sha(1), 'healthy');
  assert.equal(d.slot, 'blue', 'the simulated release is not treated as running on AWS');
  assert.equal(aws.traffic(), 'blue');
});
