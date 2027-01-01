import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AwsDriver } from '../src/deployment-engine/drivers/aws.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { ImageWatcher } from '../src/deployment-engine/image-watcher.js';
import { Deployment, Project } from '../src/models/index.js';
import { FakeAws, awsFields, sha } from './fake-aws.js';
import { connect, createProject, disconnect } from './helpers.js';

before(connect);
after(disconnect);

const setup = async (fields) => {
  await Project.deleteMany({}); // the AWS target is unique
  const aws = new FakeAws();
  const engine = new DeploymentEngine({ driver: new AwsDriver({ createClients: aws.createClients, pollMs: 1 }), secondMs: 1 });
  const newWatcher = () => new ImageWatcher({ engine, describe: async (repo, commit) => ({ message: `${repo} ${commit[0]}`, author: 'Ann' }) });
  const watcher = newWatcher();
  const project = await createProject({ aws: awsFields, ...fields });
  const look = async (w = watcher) => { await w.tick(); await engine.idle(); };
  const releases = async () => (await Deployment.find({ project: project._id }).sort({ version: 1 })).map((d) => `${d.commit.sha[0]} ${d.trigger} ${d.status}`);
  return { aws, engine, watcher, newWatcher, project, look, releases };
};

test('a newly published image is released once, and older ones never', async () => {
  const { aws, project, look, releases } = await setup();
  aws.publish(sha(1));
  await look();
  await look();
  assert.deepEqual(await releases(), [], 'it was there before DeployHub');

  aws.publish(sha(2));
  aws.publish('latest');
  await look();
  await look();
  assert.deepEqual(await releases(), ['2 push succeeded']);
  assert.equal(aws.image('blue'), sha(2));
  const { commit } = await Deployment.findOne({ project: project._id });
  assert.deepEqual([commit.message, commit.author], ['acme/shop 2', 'Ann']);
});

test('the first image of an empty repository is released, and only the newest of several', async () => {
  const { aws, look, releases } = await setup();
  await look();
  aws.publish(sha(1));
  await look();
  aws.publish(sha(2));
  aws.publish(sha(3));
  await look();
  assert.deepEqual(await releases(), ['1 push succeeded', '3 push succeeded']);
});

test('a broken version is rolled back and not tried again', async () => {
  const { aws, look, releases } = await setup();
  await look();
  aws.publish(sha(1));
  await look();
  aws.publish(sha(2), 'crash');
  await look();
  await look();
  assert.deepEqual(await releases(), ['1 push succeeded', '2 push rolled_back']);
  assert.equal(aws.traffic(), 'blue');
});

test('a version released by a webhook or a person is not released twice', async () => {
  const { aws, engine, project, look, releases } = await setup();
  await look();
  aws.publish(sha(1));
  await engine.enqueue(project._id, { trigger: 'push', commit: { sha: sha(1) }, deliveryId: 'from-github' });
  await look();
  aws.publish(sha(2));
  await engine.enqueue(project._id, { trigger: 'manual' });
  await engine.idle();
  await look();
  assert.deepEqual(await releases(), ['1 push succeeded', '2 manual succeeded']);
});

test('images published while DeployHub was stopped are released at the next start', async () => {
  const { aws, newWatcher, look, releases } = await setup();
  await look();
  aws.publish(sha(1));
  await look(newWatcher());
  assert.deepEqual(await releases(), ['1 push succeeded']);
});

test('nothing is released while the setting is off, nor afterwards for what was missed', async () => {
  const { aws, project, look, releases } = await setup({ autoDeploy: false });
  await look();
  aws.publish(sha(1));
  await look();
  await Project.updateOne({ _id: project._id }, { autoDeploy: true });
  await look();
  assert.deepEqual(await releases(), []);
  aws.publish(sha(2));
  await look();
  assert.deepEqual(await releases(), ['2 push succeeded']);
});

test('losing the connection is shown, and the image is released later', async () => {
  const { aws, watcher, project, look, releases } = await setup();
  await look();
  assert.equal(watcher.status(project._id).error, null);
  aws.publish(sha(1));
  aws.offline = true;
  await look();
  assert.match(watcher.status(project._id).error, /ENOTFOUND/);
  aws.offline = false;
  await look();
  assert.equal(watcher.status(project._id).error, null);
  assert.deepEqual(await releases(), ['1 push succeeded']);
});
