import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LiveWatcher } from '../../src/deployment-engine/watcher.js';
import { Alert, Deployment, Project, Sample } from '../../src/models/index.js';
import { Alerts } from '../../src/services/alerts.js';
import { connect, disconnect } from '../helpers.js';
import { docker, setup } from './setup.js';

let hub, watcher;
before(async () => {
  await connect();
  hub = await setup();
  watcher = new LiveWatcher({ engine: hub.engine, alerts: new Alerts({ engine: hub.engine }), sampleMs: 1000 });
  assert.equal((await hub.deploy()).status, 'succeeded');
  watcher.start();
});
after(async () => {
  watcher.stop();
  await watcher.idle();
  await hub?.cleanUp();
  await disconnect();
});

const until = async (check, what) => {
  for (let i = 0; i < 300; i++) { if (await check()) return; await sleep(100); }
  assert.fail(`Waited 30 seconds for: ${what}`);
};
const project = () => Project.findById(hub.project._id);
const recovered = (version) => async () => (await hub.live()).version === version && watcher.status(hub.project._id)?.status === 'healthy';

test('a killed live container is replaced without anyone acting', async () => {
  await hub.driver.breakLive(await project());
  await until(recovered(2), 'version 2 to be live');
  assert.equal(await hub.visit(), hub.head());
  const d = await Deployment.findOne({ project: hub.project._id, version: 2 });
  assert.equal(d.trigger, 'recovery');
  assert.deepEqual((await Alert.find({ project: hub.project._id }).sort({ at: 1 })).map((a) => a.level), ['critical', 'good']);
});

test('a live container that was removed is replaced too', async () => {
  await Deployment.updateMany({ project: hub.project._id, trigger: 'recovery' }, { trigger: 'manual' }); // a new incident, not a repeat
  docker('rm', '-f', `deployhub-${hub.project._id}-${(await hub.live()).slot}`);
  await until(recovered(3), 'version 3 to be live');
  assert.equal(await hub.visit(), hub.head());
});

test('response time, processor and memory use, and the app\'s output can be read', async () => {
  await until(async () => (await Sample.findOne({ project: hub.project._id }).sort({ at: -1 }))?.memoryMb > 0, 'a sample');
  const sample = await Sample.findOne({ project: hub.project._id }).sort({ at: -1 });
  assert.ok(sample.latencyMs > 0 && sample.cpuPercent >= 0 && sample.memoryMb < 512, JSON.stringify(sample));
  const lines = await hub.driver.logs(await project());
  assert.equal(lines[0].message, 'listening on 3000');
  assert.ok(!Number.isNaN(Date.parse(lines[0].at)));
});
