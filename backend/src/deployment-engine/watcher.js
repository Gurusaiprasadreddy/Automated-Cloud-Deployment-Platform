import { Deployment, Project, Sample, TERMINAL } from '../models/index.js';

const MAX_RECOVERIES = 3; // within one window

/**
 * Keeps checking live releases after the engine has finished with them, and repairs the ones that break.
 *
 * Repair is an ordinary blue-green release, so a replacement must prove healthy before it gets traffic:
 *   1. the same version again, because most crashes are not caused by the version;
 *   2. if that was tried already, the newest earlier version that has not been tried;
 *   3. after three attempts in the window, nothing. A person has to look.
 */
export class LiveWatcher {
  #states = new Map(); // projectId -> what is known about its live release
  #timer = null;
  #stopped = true;

  constructor({ engine, alerts, secondMs = 1000, sampleMs = 10_000, windowMs = 30 * 60_000 }) {
    Object.assign(this, { engine, alerts, secondMs, sampleMs, windowMs });
  }

  start() {
    this.#stopped = false;
    const loop = async () => {
      await this.tick().catch((err) => console.error('Watching live releases failed:', err.message));
      if (!this.#stopped) this.#timer = setTimeout(loop, this.secondMs);
    };
    loop();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  /** What the dashboard shows. Null until the first check. */
  status(projectId) {
    const state = this.#states.get(String(projectId));
    if (!state?.checkedAt) return null;
    const { status, detail, since, checkedAt, gaveUp } = state;
    return { status, detail, since, checkedAt, needsAttention: Boolean(gaveUp) };
  }

  /** Starts the checks that are due. Resolves at once, so one slow project does not delay the others. */
  async tick() {
    const projects = await Project.find({ 'live.driver': this.engine.driver.name, 'live.slot': { $exists: true } });
    const known = new Set(projects.map((p) => String(p._id)));
    for (const id of this.#states.keys()) if (!known.has(id)) this.#states.delete(id);
    for (const project of projects) {
      const state = this.#state(project);
      if (state.checking || Date.now() < state.nextAt) continue;
      state.checking = this.#check(project, state)
        .catch((err) => console.error(`Checking project ${project._id} failed:`, err.message))
        .finally(() => { state.checking = null; });
    }
  }

  /** Resolves when no check is running. */
  async idle() {
    await Promise.all([...this.#states.values()].map((s) => s.checking));
  }

  #state(project) {
    const id = String(project._id);
    const release = `${project.live.deployment}/${project.live.slot}`;
    let state = this.#states.get(id);
    if (state?.release !== release) {
      state = { release, status: 'unknown', detail: null, failures: 0, since: new Date(), nextAt: 0, sampledAt: 0 };
      this.#states.set(id, state);
    }
    return state;
  }

  async #check(project, state) {
    const { driver } = this.engine;
    const { live, health } = project;
    state.nextAt = Date.now() + health.intervalSeconds * this.secondMs;
    // The engine does its own checks during a release.
    if (await Deployment.exists({ project: project._id, status: { $nin: TERMINAL } })) return;

    const deployment = await Deployment.findById(live.deployment) ?? {};
    const ctx = { project, deployment, slot: live.slot, imageUri: live.imageUri, previous: null, watching: true, log: async () => {} };
    let result;
    try {
      result = await driver.checkHealth(ctx);
    } catch (err) {
      // The check itself did not work, for example because Docker is stopped. That says nothing about the release.
      state.failures = 0;
      this.#set(state, 'unknown', err.message);
      return;
    }
    // A release that started meanwhile may have stopped the container that was just checked.
    if (this.#states.get(String(project._id)) !== state || await this.#changed(project)) return;

    if (result.healthy && driver.usage && Date.now() - state.sampledAt >= this.sampleMs) {
      state.sampledAt = Date.now();
      this.#sample(ctx, result).catch(() => {}); // charts are not worth an error
    }

    if (result.healthy) {
      const wasDown = state.status === 'unhealthy' && Date.now() - state.since;
      state.failures = 0;
      state.gaveUp = false;
      this.#set(state, 'healthy', result.detail);
      if (wasDown) await this.alerts.send(project, { level: 'good', title: `${name(live)} works again`, detail: `It recovered by itself after ${seconds(wasDown)}.` });
      return;
    }

    state.failures++;
    if (state.failures < health.unhealthyThreshold) {
      state.detail = result.detail;
      return;
    }
    if (state.status !== 'unhealthy') {
      this.#set(state, 'unhealthy', result.detail);
      await this.alerts.send(project, { level: 'critical', title: `${name(live)} stopped working`, detail: result.detail, deployment: live.deployment });
    }
    state.checkedAt = new Date();
    state.detail = result.detail;
    if (project.autoRecover && Date.now() - state.since >= (driver.recoveryGraceMs ?? 0)) await this.#recover(project, state);
  }

  #set(state, status, detail) {
    if (state.status !== status) state.since = new Date();
    Object.assign(state, { status, detail, checkedAt: new Date() });
  }

  async #changed(project) {
    const now = await Project.findById(project._id).select('live').lean();
    return String(now?.live?.deployment) !== String(project.live.deployment)
      || Boolean(await Deployment.exists({ project: project._id, status: { $nin: TERMINAL } }));
  }

  async #sample(ctx, { latencyMs }) {
    const usage = await this.engine.driver.usage(ctx).catch(() => ({}));
    await Sample.create({ project: ctx.project._id, at: new Date(), latencyMs, ...usage });
  }

  async #recover(project, state) {
    const next = await this.#replacement(project);
    if (await this.#changed(project)) return;
    if (!next) {
      if (state.gaveUp) return;
      state.gaveUp = true;
      await this.alerts.send(project, {
        level: 'critical', title: `${name(project.live)} needs your attention`,
        detail: `Automatic recovery has no version left to try. ${state.detail ?? ''}`.trim(), deployment: project.live.deployment,
      });
      return;
    }
    await this.engine.enqueue(project._id, {
      trigger: 'recovery', triggeredBy: 'DeployHub', sourceVersion: next.version, imageUri: next.imageUri, commit: next.commit,
    });
  }

  async #replacement(project) {
    const { live } = project;
    const driver = this.engine.driver.name;
    const recent = await Deployment.find({ project: project._id, driver, trigger: 'recovery', createdAt: { $gte: new Date(Date.now() - this.windowMs) } }).lean();
    if (recent.length >= MAX_RECOVERIES) return null;
    const tried = recent.map((d) => d.imageUri);
    if (!tried.includes(live.imageUri)) {
      const source = await Deployment.findById(live.deployment).lean();
      return { version: live.version, imageUri: live.imageUri, commit: source?.commit };
    }
    return Deployment.findOne({
      project: project._id, driver, status: 'succeeded', trigger: { $ne: 'recovery' }, imageUri: { $nin: [...tried, live.imageUri] },
    }).sort({ version: -1 }).lean();
  }
}

const name = (live) => (live.version ? `Version ${live.version}` : 'The earlier release');
const seconds = (ms) => `${(ms / 1000).toFixed(0)} seconds`;
