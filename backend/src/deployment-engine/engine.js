import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Deployment, DeploymentLog, Project } from '../models/index.js';
import { isConnectionError } from './connection.js';
import { startProbe } from './traffic-probe.js';

class StageError extends Error {
  constructor(stage, message) {
    super(message);
    this.stage = stage;
  }
}

/** DeployHub is shutting down while it has no connection. The deployment stays active, so the next start rolls it back. */
class Interrupted extends Error {}

const RETRY_SECONDS = 5;

const otherSlot = (slot) => (slot === 'blue' ? 'green' : 'blue');

/**
 * Runs deployments: one at a time per project, projects in parallel.
 *
 * queued > building > deploying > validating > switching > baking > succeeded
 * Any failure once a candidate exists: rolling_back > rolled_back (or failed,
 * when there was no earlier release to fall back to).
 *
 * Emits `deployment:<id>` with { type: 'log' | 'status', data }, and `finished` with (project, deployment).
 */
export class DeploymentEngine extends EventEmitter {
  #running = new Map(); // projectId -> promise
  #wanted = new Set();  // projectIds with work that may be queued
  #seq = new Map();     // deploymentId -> last log sequence number
  #stopping = false;

  constructor({ driver, secondMs = 1000, stepTimeoutMs = 15 * 60_000 }) {
    super();
    this.setMaxListeners(0);
    this.driver = driver;
    this.secondMs = secondMs; // tests shrink this
    this.stepTimeoutMs = stepTimeoutMs;
  }

  /** Records a deployment and starts it as soon as the project is free. */
  async enqueue(projectId, fields) {
    const project = await Project.findByIdAndUpdate(projectId, { $inc: { lastVersion: 1 } }, { returnDocument: 'after' });
    if (!project) throw new Error('Project no longer exists');
    const deployment = await Deployment.create({
      ...fields,
      project: project._id,
      version: project.lastVersion,
      driver: this.driver.name,
      stages: [{ status: 'queued', at: new Date() }],
    });
    this.#kick(String(project._id));
    return deployment;
  }

  /** Cleans up after a crash or restart, then resumes queued work. Call once at startup. */
  async recover() {
    const wrongDriver = { driver: { $ne: this.driver.name } };
    await Deployment.updateMany({ ...wrongDriver, $or: [{ active: true }, { status: 'queued' }] }, {
      active: false,
      status: 'failed',
      finishedAt: new Date(),
      failure: { stage: 'queued', reason: `DeployHub was restarted with the ${this.driver.name} driver, which cannot continue this deployment` },
    });
    for (const deployment of await Deployment.find({ active: true })) {
      const project = await Project.findById(deployment.project);
      if (!project) {
        await Deployment.updateOne({ _id: deployment._id }, { active: false, status: 'failed' });
        continue;
      }
      const ctx = this.#context(project, deployment);
      if (String(project.live?.deployment) === String(deployment._id)) {
        // It had already been promoted; only the final bookkeeping was lost.
        await this.#finish(ctx, 'succeeded');
      } else if (deployment.slot) {
        await this.#rollBack(ctx, new StageError(deployment.status, 'DeployHub restarted during this deployment'));
      } else {
        await this.#fail(ctx, new StageError(deployment.status, 'DeployHub restarted during this deployment'));
      }
    }
    for (const id of await Deployment.distinct('project', { status: 'queued' })) this.#kick(String(id));
  }

  /** Resolves when no deployment is running. */
  async idle() {
    while (this.#running.size) await Promise.all(this.#running.values());
  }

  /** Stops taking queued work and waits for running deployments. */
  async stop() {
    this.#stopping = true;
    await this.idle();
  }

  #kick(projectId) {
    this.#wanted.add(projectId);
    if (this.#running.has(projectId) || this.#stopping) return;
    const run = this.#drain(projectId)
      .catch((err) => console.error(`Deployment worker for project ${projectId} stopped:`, err))
      .finally(() => {
        this.#running.delete(projectId);
        // Work that arrived while the worker was failing must not be stranded.
        if (this.#wanted.has(projectId)) this.#kick(projectId);
      });
    this.#running.set(projectId, run);
  }

  async #drain(projectId) {
    while (this.#wanted.delete(projectId)) {
      let next;
      while (!this.#stopping && (next = await this.#claim(projectId))) await this.#run(next);
    }
  }

  #claim(projectId) {
    return Deployment.findOneAndUpdate(
      { project: projectId, status: 'queued' },
      { active: true, startedAt: new Date() },
      { sort: { version: 1 }, returnDocument: 'after' },
    );
  }

  #context(project, deployment) {
    // A release made by another driver does not exist in this one.
    const live = project.live?.slot && (project.live.driver ?? 'simulated') === this.driver.name ? project.live.toObject() : null;
    const ctx = {
      project,
      deployment,
      slot: deployment.slot,
      imageUri: deployment.imageUri,
      previous: live && String(live.deployment) !== String(deployment._id) ? live : null,
    };
    ctx.log = (message, level = 'info') => this.#log(ctx, message, level);
    return ctx;
  }

  async #run(deployment) {
    const ctx = this.#context(await Project.findById(deployment.project), deployment);
    const { driver } = this;
    try {
      if (!ctx.imageUri) {
        await this.#setStatus(ctx, 'building');
        const built = await this.#step(ctx, () => driver.build(ctx));
        ctx.imageUri = built.imageUri;
        if (built.commit && !deployment.commit?.sha) ctx.commit = built.commit;
      }

      if (!ctx.previous && driver.findLive) ctx.previous = await this.#adopt(ctx);

      // Saved before anything is started, so recovery knows which slot to clean up.
      ctx.slot = ctx.previous ? otherSlot(ctx.previous.slot) : 'blue';
      await this.#setStatus(ctx, 'deploying', { slot: ctx.slot, imageUri: ctx.imageUri, ...(ctx.commit && { commit: ctx.commit }) });
      await this.#watchTraffic(ctx);
      await this.#step(ctx, () => driver.deployCandidate(ctx));

      await this.#setStatus(ctx, 'validating');
      await this.#validate(ctx);

      // Set first: if the switch half-completes, the rollback must assume traffic moved.
      await this.#setStatus(ctx, 'switching', { trafficSwitched: true });
      await this.#step(ctx, () => driver.switchTraffic(ctx));

      await this.#setStatus(ctx, 'baking');
      if (driver.afterSwitch) await this.#untilConnected(ctx, () => driver.afterSwitch(ctx));
      await this.#bake(ctx);

      await Project.updateOne({ _id: ctx.project._id }, {
        live: {
          driver: driver.name,
          slot: ctx.slot,
          deployment: deployment._id,
          version: deployment.version,
          imageUri: ctx.imageUri,
          since: new Date(),
        },
      });
    } catch (err) {
      if (err instanceof Interrupted) return;
      const failure = err instanceof StageError ? err : new StageError(deployment.status, err.message);
      if (deployment.slot) await this.#rollBack(ctx, failure);
      else await this.#fail(ctx, failure);
      return;
    }

    // The release is live. Trouble stopping the old one is a warning, not a failed release.
    try {
      await this.#step(ctx, () => driver.retire(ctx));
    } catch (err) {
      await ctx.log(`Could not stop the old release: ${err.message}`, 'warn');
    }
    await this.#finish(ctx, 'succeeded');
  }

  /** Measures what visitors experience from now until the deployment ends. Needs a live release to start from. */
  async #watchTraffic(ctx) {
    const url = ctx.previous && await this.driver.url?.(ctx.project).catch(() => null);
    if (!url) return;
    ctx.stopProbe = startProbe(url + ctx.project.health.path);
    await ctx.log(`Sending a request to ${url} every 100 ms to measure downtime`);
  }

  /** Takes over a release that is already running, so the first deployment does not replace it in place. */
  async #adopt(ctx) {
    const found = await this.#step(ctx, () => this.driver.findLive(ctx.project));
    if (!found) return null;
    const live = { ...found, driver: this.driver.name, version: 0, since: new Date() };
    await Project.updateOne({ _id: ctx.project._id }, { live });
    await ctx.log(`Found a release already running in ${found.slot}. It is kept as the version to roll back to.`);
    return live;
  }

  /** Requires consecutive passing checks before the candidate may take traffic. */
  async #validate(ctx) {
    const { intervalSeconds, healthyThreshold, maxAttempts } = ctx.project.health;
    let passes = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) await sleep(intervalSeconds * this.secondMs);
      const { healthy, detail } = await this.#check(ctx);
      passes = healthy ? passes + 1 : 0;
      await ctx.log(`Health check ${attempt}/${maxAttempts}: ${detail}`, healthy ? 'info' : 'warn');
      if (passes >= healthyThreshold) return;
    }
    throw new StageError('validating', `Not healthy after ${maxAttempts} checks`);
  }

  /** Watches the new release while it serves real traffic. */
  async #bake(ctx) {
    const { intervalSeconds, unhealthyThreshold, bakeSeconds } = ctx.project.health;
    await ctx.log(`Watching the new release for ${bakeSeconds}s before retiring the old one`);
    // Always enough checks to be able to reach the threshold.
    const checks = Math.max(unhealthyThreshold, Math.ceil(bakeSeconds / intervalSeconds));
    let failures = 0;
    for (let i = 0; i < checks; i++) {
      await sleep(intervalSeconds * this.secondMs);
      const { healthy, certain, detail } = await this.#check(ctx);
      failures = healthy ? 0 : failures + 1;
      if (!healthy) await ctx.log(`Live check failed${certain ? '' : ` (${failures}/${unhealthyThreshold})`}: ${detail}`, 'warn');
      if (!healthy && certain) throw new StageError('baking', `The new version stopped working after receiving traffic: ${detail}`);
      if (failures >= unhealthyThreshold) {
        throw new StageError('baking', `Failed ${failures} health checks in a row after receiving traffic`);
      }
    }
  }

  /** A check that gets an error for an answer counts as unhealthy. One that gets no answer is repeated. */
  async #check(ctx) {
    try {
      return await this.#untilConnected(ctx, () => this.driver.checkHealth(ctx));
    } catch (err) {
      if (err instanceof Interrupted) throw err;
      return { healthy: false, detail: err.message };
    }
  }

  /**
   * Runs a driver call, and repeats it for as long as the platform cannot be reached. There is no time limit:
   * without a connection nothing can be decided or changed, and both versions keep running meanwhile.
   */
  async #untilConnected(ctx, fn) {
    for (let lostAt = null; ;) {
      try {
        const result = await this.#step(ctx, fn);
        if (lostAt) await ctx.log(`Connected again after ${Math.round((Date.now() - lostAt) / 1000)} s`);
        return result;
      } catch (err) {
        if (!isConnectionError(err)) throw err;
        if (!lostAt) await ctx.log(`Cannot reach the platform, trying again until it answers: ${err.message}`, 'warn');
        lostAt ??= Date.now();
        if (this.#stopping) throw new Interrupted(err.message);
        await sleep(RETRY_SECONDS * this.secondMs);
      }
    }
  }

  async #rollBack(ctx, failure) {
    const started = Date.now();
    await ctx.log(failure.message, 'error');
    await this.#setStatus(ctx, 'rolling_back', { failure: { stage: failure.stage, reason: failure.message } });
    let status = ctx.previous ? 'rolled_back' : 'failed';
    try {
      await this.#untilConnected(ctx, () => this.driver.rollback(ctx));
      const previous = ctx.previous?.version ? `Version ${ctx.previous.version}` : 'The earlier release';
      if (ctx.previous) await ctx.log(ctx.deployment.trigger === 'recovery' ? `${previous} has the traffic again, but it was not healthy` : `${previous} is serving traffic`);
    } catch (err) {
      if (err instanceof Interrupted) return;
      status = 'failed';
      await ctx.log(`Rollback failed, manual action needed: ${err.message}`, 'error');
      await Deployment.updateOne({ _id: ctx.deployment._id }, {
        'failure.reason': `${failure.message}. Rollback also failed: ${err.message}`,
      });
    }
    await this.#finish(ctx, status, { rollbackDurationMs: Date.now() - started });
  }

  async #fail(ctx, failure) {
    await ctx.log(failure.message, 'error');
    await this.#finish(ctx, 'failed', { failure: { stage: failure.stage, reason: failure.message } });
  }

  async #finish(ctx, status, extra = {}) {
    if (ctx.stopProbe) {
      const traffic = await ctx.stopProbe();
      extra = { ...extra, traffic };
      await ctx.log(traffic.failed
        ? `Downtime test: ${traffic.failed} of ${traffic.requests} requests failed, longest outage ${(traffic.longestOutageMs / 1000).toFixed(1)} s`
        : `Downtime test: all ${traffic.requests} requests succeeded`, traffic.failed ? 'warn' : 'info');
    }
    const finishedAt = new Date();
    await this.#setStatus(ctx, status, {
      ...extra,
      active: false,
      finishedAt,
      durationMs: finishedAt - ctx.deployment.startedAt,
    });
    this.#seq.delete(String(ctx.deployment._id));
    this.emit('finished', ctx.project, ctx.deployment);
  }

  async #setStatus(ctx, status, extra = {}) {
    const { deployment } = ctx;
    const stage = { status, at: new Date() };
    await Deployment.updateOne({ _id: deployment._id }, { $set: { status, ...extra }, $push: { stages: stage } });
    Object.assign(deployment, { status, ...extra });
    this.emit(`deployment:${deployment._id}`, { type: 'status', data: { status, at: stage.at } });
  }

  async #log(ctx, message, level) {
    const id = String(ctx.deployment._id);
    if (!this.#seq.has(id)) {
      const last = await DeploymentLog.findOne({ deployment: id }).sort({ seq: -1 }).lean();
      this.#seq.set(id, last?.seq ?? 0);
    }
    const seq = this.#seq.get(id) + 1;
    this.#seq.set(id, seq);
    const data = { seq, at: new Date(), level, stage: ctx.deployment.status, message };
    await DeploymentLog.create({ deployment: id, ...data });
    this.emit(`deployment:${id}`, { type: 'log', data });
  }

  /** Runs a driver call with a time limit, so a hung call cannot block the project forever. */
  async #step(ctx, fn) {
    const limit = new AbortController(); // stops the timer once the call has finished
    const work = new AbortController(); // stops the call once the time is up
    ctx.signal = work.signal;
    try {
      return await Promise.race([
        fn(),
        sleep(this.stepTimeoutMs, undefined, { signal: limit.signal }).then(() => {
          const error = new Error(`Timed out during ${ctx.deployment.status}`);
          work.abort(error);
          throw error;
        }),
      ]);
    } finally {
      limit.abort();
    }
  }
}
