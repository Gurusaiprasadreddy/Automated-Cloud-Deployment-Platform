// Repeats each kind of release on AWS and writes one line for each to a CSV file. See docs/AWS-DRIVER.md.
// It releases images that are already in ECR, so nothing is pushed, and uses its own temporary database.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { AwsDriver } from '../src/deployment-engine/drivers/aws.js';
import { DeploymentEngine } from '../src/deployment-engine/engine.js';
import { Deployment, Project } from '../src/models/index.js';
import { awsSchema, healthDefaults } from '../src/routes/projects.js';

const EXPECTED = { normal: 'succeeded', unhealthy: 'rolled_back', crash: 'rolled_back' };
const COLUMNS = ['release', 'run', 'startedAt', 'commit', 'status', 'trafficSwitched', 'durationMs', 'rollbackMs', 'switchedAt', 'failedAt', 'finishedAt', 'asExpected'];

/** The kinds take turns, so a change in the network or on AWS during the test affects all of them. */
export function plan(runs, commits) {
  const list = [];
  for (let run = 1; run <= runs; run++) {
    list.push({ release: 'normal', run, commit: commits.normal[(run - 1) % commits.normal.length] });
    list.push({ release: 'unhealthy', run, commit: commits.unhealthy });
    list.push({ release: 'crash', run, commit: commits.crash });
  }
  return list;
}

export async function evaluate({ engine, project, releases, pauseMs = 20_000, onResult = () => {}, until = Infinity }) {
  const results = [];
  for (const { release, run, commit } of releases) {
    if (Date.now() > until) throw new Error(`Out of time after ${results.length} of ${releases.length} releases`);
    const { _id } = await engine.enqueue(project._id, { trigger: 'push', commit: { sha: commit } });
    await engine.idle();
    const d = await Deployment.findById(_id).lean();
    const at = (status) => d.stages.find((s) => s.status === status)?.at.toISOString();
    const result = {
      release, run, startedAt: d.startedAt.toISOString(), commit: commit.slice(0, 7), status: d.status, trafficSwitched: Boolean(d.trafficSwitched),
      durationMs: d.durationMs, rollbackMs: d.rollbackDurationMs, switchedAt: at('baking'), failedAt: at('rolling_back'), finishedAt: d.finishedAt.toISOString(),
      // An unhealthy version must fail before it gets visitors, and a crashing one after.
      asExpected: d.status === EXPECTED[release] && Boolean(d.trafficSwitched) === (release !== 'unhealthy'),
    };
    results.push(result);
    onResult(result, d.failure?.reason);
    // Without a working version behind it, further results would mean nothing.
    if (d.status === 'failed') throw new Error(`Stopped, the rollback did not work: ${d.failure?.reason}`);
    await sleep(pauseMs);
  }
  return results;
}

export const csvLine = (result) => COLUMNS.map((c) => result[c] ?? '').join();

export function summary(results) {
  const seconds = (values) => {
    const s = values.filter((v) => v !== undefined).sort((a, b) => a - b).map((v) => v / 1000);
    if (!s.length) return '-';
    const median = (s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2;
    return `${median.toFixed(1)} s (${s[0].toFixed(1)}–${s.at(-1).toFixed(1)})`;
  };
  return ['| Release | As expected | Total time, median (range) | Rollback |', '|---|---|---|---|',
    ...Object.keys(EXPECTED).map((kind) => {
      const own = results.filter((r) => r.release === kind);
      return `| ${kind} | ${own.filter((r) => r.asExpected).length} of ${own.length} | ${seconds(own.map((r) => r.durationMs))} | ${seconds(own.map((r) => r.rollbackMs))} |`;
    })].join('\n');
}

async function waitForVisitors(driver, project) {
  console.log('Waiting for visitors. Start the Visitor test on GitHub now.');
  for (let i = 0; i < 360; i++) {
    const lines = await driver.logs(project).catch(() => []);
    if (lines.filter((l) => l.message.includes('/api/version') && Date.now() - Date.parse(l.at) < 30_000).length > 50) return;
    await sleep(10_000);
  }
  throw new Error('No visitors came within an hour');
}

async function main() {
  const { TARGET_FILE, OUTPUT, NORMAL, UNHEALTHY, CRASH, RUNS = '10', MAX_MINUTES = '150' } = process.env;
  const commits = { normal: (NORMAL ?? '').split(','), unhealthy: UNHEALTHY, crash: CRASH };
  for (const sha of [...commits.normal, commits.unhealthy, commits.crash]) if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('NORMAL, UNHEALTHY and CRASH must be full commit SHAs');
  const driver = new AwsDriver();
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { dbName: `deployhub_test_evaluation_${Date.now()}`, serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
    const project = await Project.create({
      owner: new mongoose.Types.ObjectId(), name: 'evaluation', repo: { fullName: 'evaluation/evaluation', branch: 'main' }, containerPort: 3000,
      health: healthDefaults('aws'), webhookSecret: 'unused', aws: awsSchema.parse(JSON.parse(readFileSync(TARGET_FILE, 'utf8'))),
    });
    for (const sha of new Set([...commits.normal, commits.unhealthy, commits.crash])) {
      if (!await driver.hasImage(project, sha)) throw new Error(`The image of commit ${sha.slice(0, 7)} is not in ECR`);
    }
    await waitForVisitors(driver, project);
    const engine = new DeploymentEngine({ driver });
    const releases = plan(Number(RUNS), commits);
    writeFileSync(OUTPUT, `${COLUMNS.join()}\n`, { flag: 'wx' });
    const done = [];
    const onResult = (result, reason) => {
      done.push(result);
      appendFileSync(OUTPUT, `${csvLine(result)}\n`);
      console.log(`${result.finishedAt.slice(11, 19)} ${done.length}/${releases.length} ${result.release} ${result.status}${result.asExpected ? '' : ' NOT AS EXPECTED'} ${(result.durationMs / 1000).toFixed(0)} s ${reason ?? ''}`);
    };
    try {
      await evaluate({ engine, project, releases, onResult, until: Date.now() + Number(MAX_MINUTES) * 60_000 });
    } finally {
      console.log(summary(done));
    }
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
