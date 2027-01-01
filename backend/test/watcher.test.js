import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AwsDriver } from '../src/deployment-engine/drivers/aws.js';
import { SimulatedDriver } from '../src/deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { LiveWatcher } from '../src/deployment-engine/watcher.js';
import { Alert, Deployment, Project, Sample } from '../src/models/index.js';
import { Alerts } from '../src/services/alerts.js';
import { FakeAws, awsFields, sha } from './fake-aws.js';
import { connect, createProject, disconnect, messages, reload } from './helpers.js';

before(connect);
after(disconnect);

/** Images named in `bad` fail as soon as they are live and watched; those in `dead` cannot be released at all. */
class FaultyDriver extends SimulatedDriver {
  bad = new Set();
  dead = new Set();
  constructor() { super({ stepMs: 0 }); }
  async checkHealth(ctx) {
    if (this.unreachable) throw new Error('Docker is not running');
    if (this.dead.has(ctx.imageUri) || (ctx.watching && this.bad.has(ctx.imageUri))) return { healthy: false, detail: 'GET /health returned 503' };
    return super.checkHealth(ctx);
  }
}

const setup = async ({ driver = new FaultyDriver(), project: fields, ...options } = {}) => {
  await Project.deleteMany({});
  const engine = new DeploymentEngine({ driver, secondMs: 1 });
  const watcher = new LiveWatcher({ engine, alerts: new Alerts({ engine }), secondMs: 0, sampleMs: 0, ...options });
  const project = await createProject(fields);
  const deploy = async (extra = {}) => {
    const d = await engine.enqueue(project._id, { trigger: 'manual', scenario: 'healthy', ...extra });
    await engine.idle();
    return reload(d);
  };
  const watch = async (rounds = 1) => {
    for (let i = 0; i < rounds; i++) { await watcher.tick(); await watcher.idle(); await engine.idle(); }
    await new Promise((resolve) => setTimeout(resolve, 30)); // alerts about finished releases are written in the background
  };
  return {
    driver, engine, watcher, project, deploy, watch,
    live: async () => (await Project.findById(project._id)).live,
    status: () => watcher.status(project._id),
    recoveries: () => Deployment.find({ project: project._id, trigger: 'recovery' }).sort({ version: 1 }),
    alerts: async () => (await Alert.find({ project: project._id }).sort({ at: 1, _id: 1 })).map((a) => `${a.level}: ${a.title}`),
  };
};

test('a healthy release is left alone', async () => {
  const { deploy, watch, status, recoveries, alerts } = await setup();
  await watch();
  assert.equal(status(), null, 'nothing is live yet');
  await deploy();
  await watch(5);
  assert.equal(status().status, 'healthy');
  assert.equal((await recoveries()).length, 0);
  assert.deepEqual(await alerts(), []);
});

test('a broken live release is started again in the other slot', async () => {
  const { driver, project, deploy, watch, live, status, recoveries, alerts } = await setup();
  const first = await deploy();
  await driver.breakLive(await Project.findById(project._id));
  await watch(1);
  assert.equal((await recoveries()).length, 0, 'one failed check is not enough');
  await watch(2);
  const [recovery] = await recoveries();
  assert.equal(recovery.status, 'succeeded');
  assert.equal(recovery.imageUri, first.imageUri);
  assert.equal(recovery.sourceVersion, 1);
  assert.equal((await live()).version, 2);
  assert.equal((await live()).slot, 'green');
  await watch(3);
  assert.equal(status().status, 'healthy');
  assert.equal((await recoveries()).length, 1);
  assert.deepEqual(await alerts(), ['critical: Version 1 stopped working', 'good: Version 2 replaced the broken release']);
});

test('a version that keeps breaking is replaced by the one before it', async () => {
  const { driver, deploy, watch, live, recoveries } = await setup();
  const good = await deploy();
  const bad = await deploy();
  driver.bad.add(bad.imageUri);
  await watch(8);
  const tried = await recoveries();
  assert.deepEqual(tried.map((d) => d.imageUri), [bad.imageUri, good.imageUri]);
  assert.equal((await live()).imageUri, good.imageUri);
});

test('recovery stops when no version works, says so once, and resumes when the release works again', async () => {
  const { driver, deploy, watch, status, recoveries, alerts, live } = await setup();
  const versions = [await deploy(), await deploy()];
  for (const { imageUri } of versions) driver.dead.add(imageUri);
  await watch(15);
  assert.equal((await recoveries()).length, 2);
  assert.ok((await recoveries()).every((d) => d.status === 'rolled_back'));
  assert.match((await messages((await recoveries())[0])).join('\n'), /has the traffic again, but it was not healthy/);
  assert.equal(status().needsAttention, true);
  assert.equal((await alerts()).filter((a) => a.includes('needs your attention')).length, 1);

  driver.dead.clear();
  await watch(1);
  assert.equal(status().status, 'healthy');
  assert.equal(status().needsAttention, false);
  assert.equal((await alerts()).at(-1), 'good: Version 2 works again');
  assert.equal((await live()).version, 2);
});

test('at most three recoveries run in one window', async () => {
  const { driver, deploy, watch, recoveries } = await setup();
  for (let i = 0; i < 5; i++) driver.dead.add((await deploy()).imageUri);
  await watch(20);
  assert.equal((await recoveries()).length, 3);
});

test('a check that cannot be made changes nothing', async () => {
  const { driver, deploy, watch, status, recoveries, alerts } = await setup();
  await deploy();
  driver.unreachable = true;
  await watch(6);
  assert.equal(status().status, 'unknown');
  assert.match(status().detail, /Docker is not running/);
  assert.equal((await recoveries()).length, 0);
  assert.deepEqual(await alerts(), []);
});

test('recovery can be switched off, and alerts are still raised', async () => {
  const { driver, project, deploy, watch, recoveries, alerts } = await setup({ project: { autoRecover: false } });
  await deploy();
  await driver.breakLive(await Project.findById(project._id));
  await watch(6);
  assert.equal((await recoveries()).length, 0);
  assert.deepEqual(await alerts(), ['critical: Version 1 stopped working']);
});

test('nothing is checked while a release is waiting or running', async () => {
  const { driver, project, deploy, watch, status, recoveries } = await setup();
  await deploy();
  driver.dead.add((await reloadLive(project)).imageUri);
  const queued = await Deployment.create({ project: project._id, version: 70, trigger: 'manual', driver: 'simulated', status: 'queued' });
  await watch(6);
  assert.equal(status(), null);
  assert.equal((await recoveries()).length, 0);
  await queued.deleteOne();
});
const reloadLive = async (project) => (await Project.findById(project._id)).live;

test('releases that fail raise an alert with the reason', async () => {
  const { deploy, watch, alerts, project } = await setup();
  await deploy();
  await deploy({ scenario: 'unhealthy' });
  await deploy({ scenario: 'build_failure' });
  await watch();
  assert.deepEqual(await alerts(), ['warning: Version 2 was rolled back', 'critical: Version 3 failed']);
  assert.match((await Alert.findOne({ project: project._id, title: /rolled back/ })).detail, /Not healthy after/);
});

test('usage is sampled from drivers that report it', async () => {
  const driver = Object.assign(new FaultyDriver(), { usage: async () => ({ cpuPercent: 1.5, memoryMb: 40 }) });
  const { deploy, watch, project } = await setup({ driver });
  await deploy();
  await watch(2);
  const [sample] = await Sample.find({ project: project._id });
  assert.equal(sample.cpuPercent, 1.5);
  assert.equal(sample.memoryMb, 40);
});

const awsSetup = async (target = {}) => {
  const aws = new FakeAws();
  const driver = new AwsDriver({ createClients: aws.createClients, pollMs: 1 });
  const hub = await setup({ driver, project: { aws: { ...awsFields, logGroup: '/deployhub/sample-app-dev', alertsTopicArn: 'arn:aws:sns:ap-south-1:123456789012:deployhub-dev-alerts', ...target } } });
  return { ...hub, aws, release: (tag, behaviour) => { aws.publish(tag, behaviour); return hub.deploy({ trigger: 'push', commit: { sha: tag } }); } };
};

test('AWS: ECS gets time to repair a service, then DeployHub replaces it and sends an email', async () => {
  const { aws, driver, release, watch, live, recoveries } = await awsSetup();
  await release(sha(1), 'healthy');
  aws.services.blue.desired = 0; // no task is left
  await watch(5);
  assert.equal((await recoveries()).length, 0);
  assert.equal(aws.messages.length, 1);
  assert.match(aws.messages[0].Subject, /^DeployHub: project-\w+: Version 1 stopped working$/);

  driver.recoveryGraceMs = 0;
  await watch(1);
  assert.equal((await recoveries())[0].status, 'succeeded');
  assert.equal((await live()).slot, 'green');
  assert.equal(aws.traffic(), 'green');
  assert.match(aws.messages.at(-1).Message, /receives all traffic/);
});

test('AWS: one failing task of several does not count as an outage', async () => {
  const { aws, driver, project, release } = await awsSetup();
  await release(sha(1), 'healthy');
  aws.services.blue.desired = 2;
  aws.failing = 1;
  const ctx = { project: await Project.findById(project._id), slot: 'blue' };
  assert.equal((await driver.checkHealth({ ...ctx, watching: true })).healthy, true);
  assert.equal((await driver.checkHealth(ctx)).healthy, false, 'a new version must be healthy completely');
  aws.failing = 2;
  assert.equal((await driver.checkHealth({ ...ctx, watching: true })).healthy, false);
});

test('AWS: metrics combine both slots, cover all pages and are read at most once a minute', async () => {
  const { aws, driver, project } = await awsSetup();
  const t = [new Date(60_000), new Date(120_000)];
  aws.metrics = {
    requests_blue: [[t[0], 10], [t[1], 20]], requests_green: [[t[1], 5]],
    errors_blue: [[t[1], 2]], errors_loadbalancer: [[t[0], 7], [t[1], 5]], tasks_blue: [[t[1], 1]], tasks_green: [[t[1], 2]],
    latency_blue: [[t[1], 0.05]], latency_green: [[t[1], 0.2]],
  };
  const range = { from: t[0], to: t[1] };
  const charts = Object.fromEntries((await driver.metrics(project, range)).map((c) => [c.id, c.points]));
  assert.deepEqual(charts.requests, [[60_000, 10], [120_000, 25]]);
  assert.deepEqual(charts.latency, [[120_000, 200]], 'the slower slot, in milliseconds');
  assert.deepEqual(charts.errors, [[60_000, 7], [120_000, 7]], 'errors of the app and of the load balancer');
  assert.deepEqual(charts.tasks, [[120_000, 3]]);
  assert.deepEqual(charts.memory, []);
  const query = (id) => Object.fromEntries(aws.metricQueries.find((q) => q.Id === id).MetricStat.Metric.Dimensions.map((d) => [d.Name, d.Value]));
  assert.deepEqual(query('requests_green'), { LoadBalancer: 'app/deployhub-dev/1', TargetGroup: 'targetgroup/sample-app-dev-green/bbbb' });
  assert.deepEqual(query('errors_loadbalancer'), { LoadBalancer: 'app/deployhub-dev/1' });
  assert.deepEqual(query('cpu_blue'), { ClusterName: 'deployhub-dev', ServiceName: 'sample-app-dev-blue' });
  const calls = aws.calls.length;
  await driver.metrics(project, range);
  assert.equal(aws.calls.length, calls);
});

test('AWS: logs of all recent tasks are merged in order', async () => {
  const { driver, project } = await awsSetup();
  assert.deepEqual((await driver.logs(project)).map((l) => l.message), ['one', 'two', 'three']);
  const old = await awsSetup({ logGroup: undefined });
  await assert.rejects(old.driver.logs(old.project), /no log group/);
});

test('AWS: a message that cannot be sent is recorded and changes nothing else', async () => {
  const { aws, project, release, live } = await awsSetup();
  await release(sha(1), 'healthy');
  aws.fail = { Publish: new Error('not authorized to perform sns:Publish') };
  const bad = await release(sha(2), 'unhealthy');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(bad.status, 'rolled_back');
  assert.equal((await live()).version, 1);
  assert.equal((await Alert.findOne({ project: project._id })).delivery, 'failed');
});
