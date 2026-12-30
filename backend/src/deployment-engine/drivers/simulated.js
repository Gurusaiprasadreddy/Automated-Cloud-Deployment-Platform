import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Stands in for AWS so the engine can be developed and tested offline.
 * Every driver implements these methods:
 *
 *   build(ctx)            -> { imageUri, commit? }
 *   deployCandidate(ctx)  start ctx.slot running ctx.imageUri, no traffic yet
 *   checkHealth(ctx)      -> { healthy, detail } for ctx.slot
 *   switchTraffic(ctx)    send all traffic to ctx.slot
 *   rollback(ctx)         send traffic to ctx.previous (or nowhere), stop ctx.slot
 *   retire(ctx)           stop the old slot after a successful release
 *   url(project)          optional: -> address of the live release. The engine measures downtime there
 *   destroy(project)      optional: remove everything the driver created for a project
 *   findLive(project)     optional: -> { slot, imageUri } of a release DeployHub did not start, or null
 *
 * rollback and retire must be idempotent: the engine repeats them after a restart.
 * ctx = { project, deployment, slot, imageUri, previous, log, signal }
 * signal is aborted when a step runs out of time; a driver must then stop making changes.
 */
export class SimulatedDriver {
  name = 'simulated';
  supportsScenarios = true; // accepts deployments that fail on purpose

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
    const broken = scenario === 'unhealthy' || (scenario === 'crash_after_switch' && trafficSwitched);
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

  async retire(ctx) {
    if (ctx.previous) await this.#steps(ctx, [`Drained and stopped the ${ctx.previous.slot} service`]);
  }
}
