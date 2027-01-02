import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { csvLine, evaluate, plan, summary } from '../scripts/evaluate-aws.js';
import { AwsDriver } from '../src/deployment-engine/drivers/aws.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { FakeAws, awsFields, sha } from './fake-aws.js';
import { connect, createProject, disconnect } from './helpers.js';

before(connect);
after(disconnect);

const commits = { normal: [sha(1), sha(2)], unhealthy: sha(3), crash: sha(4) };

test('the evaluation repeats every kind of release and judges the results', async () => {
  const aws = new FakeAws();
  const driver = new AwsDriver({ createClients: aws.createClients, pollMs: 1 });
  const project = await createProject({ aws: awsFields });
  for (const [tag, behaviour] of [[sha(1), 'healthy'], [sha(2), 'healthy'], [sha(3), 'unhealthy'], [sha(4), 'crash']]) aws.publish(tag, behaviour);
  assert.equal(await driver.hasImage(project, sha(1)), true);
  assert.equal(await driver.hasImage(project, sha(9)), false);

  const engine = new DeploymentEngine({ driver, secondMs: 1 });
  const lines = [];
  const options = { engine, project, pauseMs: 0, onResult: (r) => lines.push(csvLine(r)) };
  const results = await evaluate({ ...options, releases: plan(3, commits) });
  assert.equal(results.length, 9);
  assert.ok(results.every((r) => r.asExpected), JSON.stringify(results));
  assert.equal(aws.image(aws.traffic()), sha(1), 'the newest normal version is live');
  assert.match(lines[2], /^crash,1,.*,4444444,rolled_back,true,\d+,\d+,.+Z,.+Z,.+Z,true$/);
  assert.match(summary(results), /\| unhealthy \| 3 of 3 \| .+ s \(.+\) \|/);

  aws.publish(sha(3), 'healthy');
  const [wrong] = await evaluate({ ...options, releases: [{ release: 'unhealthy', run: 1, commit: sha(3) }] });
  assert.equal(wrong.asExpected, false, 'a version that should have failed is noticed');
  await assert.rejects(evaluate({ ...options, releases: plan(1, commits), until: Date.now() - 1 }), /Out of time/);
});
