import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Stands in for AWS so the engine can be developed and tested offline.
 * Every driver implements these methods:
 *
 *   build(ctx)            -> { imageUri, commit? }
 *   deployCandidate(ctx)  start ctx.slot running ctx.imageUri, no traffic yet
 *   afterSwitch(ctx)      optional work once traffic has moved; repeated while the platform cannot be reached
 *   checkHealth(ctx)      -> { healthy, detail, certain? } for ctx.slot. `certain` rolls a live release back without a second check
 *   switchTraffic(ctx)    send all traffic to ctx.slot
 *   rollback(ctx)         send traffic to ctx.previous (or nowhere), stop ctx.slot
 *   retire(ctx)           stop the old slot after a successful release
 *   newestImage(project)  optional: -> { sha, pushedAt } of the last published image, or null. Turns on automatic releases
 *   url(project)          optional: -> address of the live release. The engine measures downtime there
 *   destroy(project)      optional: remove everything the driver created for a project
 *   findLive(project)     optional: -> { slot, imageUri } of a release DeployHub did not start, or null
 *
 *   breakLive(project)    optional: make the live release fail, for demonstrations
 *   usage(ctx)            optional: -> { cpuPercent, memoryMb } of ctx.slot
 *   metrics(project, { from, to })  optional: -> [{ id, label, unit, points: [[ms, value]] }]. Replaces usage
 *   logs(project)         optional: -> [{ at, message }], the live release's newest output, oldest first
 *   notify(project, { subject, message })  optional: -> true when a message was sent to people
 *   recoveryGraceMs       optional: how long the platform gets to repair a live release itself
 *
 * checkHealth is also called for live releases, with ctx.watching set. It must throw only when the check
 * itself is impossible: that counts as a failure during a release, but as "unknown" for a live one.
 * Errors that isConnectionError() recognises are different: the engine repeats checkHealth and rollback after them.
 * rollback and retire must be idempotent: the engine repeats them after a restart.
 * ctx = { project, deployment, slot, imageUri, previous, log, signal }
 * signal is aborted when a step runs out of time; a driver must then stop making changes.
 */
export class SimulatedDriver {
  name = 'simulated';
  supportsScenarios = true; // accepts deployments that fail on purpose

  #broken = new Set(); // deployments broken on purpose

  constructor({ stepMs = 700 } = {}) {
    this.stepMs = stepMs;
  }

  async #steps(ctx, lines) {
    for (const line of lines) {
      await sleep(this.stepMs);
      await ctx.log(line);
    }
  }

  async build(ctx) {
    const tag = ctx.deployment.commit?.sha?.slice(0, 12) || `v${ctx.deployment.version}`;
    const imageUri = `simulated.local/${ctx.project.repo.fullName.toLowerCase()}:${tag}`;
    await this.#steps(ctx, [`Checking out ${ctx.project.repo.fullName}@${ctx.project.repo.branch}`, 'Running tests']);
    if (ctx.deployment.scenario === 'build_failure') throw new Error('Tests failed: 1 of 24 did not pass');
    await this.#steps(ctx, ['Building Docker image', `Pushing ${imageUri}`]);
    return { imageUri };
  }

  async deployCandidate(ctx) {
    await this.#steps(ctx, [
      `Registering task definition with ${ctx.imageUri}`,
      `Starting tasks in the ${ctx.slot} service`,
      'Tasks are running',
    ]);
  }

  async checkHealth(ctx) {
    const { scenario, trafficSwitched } = ctx.deployment;
    const broken = this.#broken.has(String(ctx.deployment._id)) || scenario === 'unhealthy' || (scenario === 'crash_after_switch' && trafficSwitched);
    const target = `GET ${ctx.project.health.path}`;
    return broken
      ? { healthy: false, detail: `${target} returned 503` }
      : { healthy: true, detail: `${target} returned 200` };
  }

  async switchTraffic(ctx) {
    await this.#steps(ctx, [`Load balancer now sends 100% of traffic to ${ctx.slot}`]);
  }

  async rollback(ctx) {
    await this.#steps(ctx, [
      ctx.previous ? `Load balancer sends 100% of traffic to ${ctx.previous.slot}` : 'No previous release, so no slot receives traffic',
      `Stopped tasks in the ${ctx.slot} service`,
    ]);
  }

  async breakLive(project) {
    this.#broken.add(String(project.live.deployment));
  }

  async retire(ctx) {
    if (ctx.previous) await this.#steps(ctx, [`Drained and stopped the ${ctx.previous.slot} service`]);
  }
}
