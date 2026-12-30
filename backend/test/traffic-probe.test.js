import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SimulatedDriver } from '../src/deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { startProbe } from '../src/deployment-engine/traffic-probe.js';
import { connect, createProject, disconnect, messages, reload } from './helpers.js';

let status = 200;
let url;
const server = createServer((req, res) => { res.statusCode = status; res.end(); });
before(async () => {
  await connect();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.closeAllConnections(); server.close(); await disconnect(); });

test('counts failed requests and measures the longest outage', async () => {
  const stop = startProbe(url, { intervalMs: 20 });
  await sleep(200);
  status = 502;
  await sleep(500);
  status = 200;
  await sleep(200);
  const result = await stop();
  assert.ok(result.failed > 5 && result.failed < result.requests, JSON.stringify(result));
  assert.ok(result.longestOutageMs >= 400 && result.longestOutageMs < 800, JSON.stringify(result));
});

test('a page that is missing is an answer, a server that is gone is an outage', async () => {
  status = 404;
  const missing = startProbe(url, { intervalMs: 20 });
  await sleep(100);
  assert.equal((await missing()).failed, 0);
  status = 200;

  const gone = startProbe('http://127.0.0.1:1', { intervalMs: 20 });
  await sleep(200);
  const result = await gone();
  assert.equal(result.failed, result.requests);
  assert.ok(result.longestOutageMs >= 150, JSON.stringify(result));
});

test('the engine measures every release that replaces a live one', async () => {
  const driver = Object.assign(new SimulatedDriver({ stepMs: 0 }), { url: async () => url });
  const engine = new DeploymentEngine({ driver, secondMs: 1 });
  const project = await createProject();
  const deploy = async (scenario) => {
    const d = await engine.enqueue(project._id, { trigger: 'manual', scenario });
    await engine.idle();
    return reload(d);
  };
  assert.equal((await deploy('healthy')).traffic?.requests, undefined);
  for (const scenario of ['healthy', 'unhealthy']) {
    const d = await deploy(scenario);
    assert.ok(d.traffic.requests >= 1);
    assert.equal(d.traffic.failed, 0);
    assert.match((await messages(d)).at(-1), /^Downtime test: all \d+ requests succeeded$/);
  }
});
