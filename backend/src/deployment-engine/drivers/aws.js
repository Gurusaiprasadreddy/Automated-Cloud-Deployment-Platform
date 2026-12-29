import { setTimeout as sleep } from 'node:timers/promises';
import { DescribeImagesCommand, ECRClient } from '@aws-sdk/client-ecr';
import {
  DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, RegisterTaskDefinitionCommand, UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import {
  DescribeRulesCommand, DescribeTargetHealthCommand, ElasticLoadBalancingV2Client, ModifyRuleCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { Build } from '../../models/index.js';

const CONTAINER = 'app'; // name used by the Terraform app module
const COMMIT_TAG = /^[0-9a-f]{40}$/;

// The parts of a described task definition that may be sent back when registering a new revision.
const TASK_FIELDS = [
  'family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'containerDefinitions', 'volumes', 'placementConstraints',
  'requiresCompatibilities', 'cpu', 'memory', 'runtimePlatform', 'ephemeralStorage', 'pidMode', 'ipcMode', 'proxyConfiguration',
];

function defaultClients(region) {
  return {
    ecs: new ECSClient({ region }),
    elb: new ElasticLoadBalancingV2Client({ region }),
    ecr: new ECRClient({ region }),
  };
}

const otherSlot = (slot) => (slot === 'blue' ? 'green' : 'blue');

/**
 * Releases to the ECS services and load balancer rule that Terraform created.
 * Credentials come from the standard AWS chain (profile, SSO or task role), never from DeployHub's own settings.
 * The interface is described in simulated.js.
 */
export class AwsDriver {
  name = 'aws';
  #clients = new Map();

  constructor({ createClients = defaultClients, pollMs = 5000 } = {}) {
    this.createClients = createClients;
    this.pollMs = pollMs;
  }

  #aws(project) {
    const target = project.aws;
    if (!target?.listenerRuleArn) throw new Error('This project has no AWS target. Add it under Settings.');
    const region = target.listenerRuleArn.split(':')[3];
    if (!this.#clients.has(region)) this.#clients.set(region, this.createClients(region));
    return { ...this.#clients.get(region), target };
  }

  /** Calls `check` until it returns a value. The engine aborts the signal when the step runs out of time. */
  async #poll(ctx, check) {
    const { signal } = ctx;
    for (;;) {
      signal?.throwIfAborted();
      const result = await check();
      if (result) return result;
      await sleep(this.pollMs, undefined, { signal });
    }
  }

  /** Waits for GitHub Actions to publish the image. DeployHub does not build anything itself. */
  async build(ctx) {
    const { project, deployment } = ctx;
    const { target } = this.#aws(project);
    const sha = deployment.commit?.sha;

    if (!sha) {
      const tag = await this.#newestImage(project);
      await ctx.log(`Using the newest published image, commit ${tag.slice(0, 12)}`);
      return { imageUri: `${target.repositoryUrl}:${tag}` };
    }

    await ctx.log(`Waiting for GitHub Actions to publish the image for commit ${sha.slice(0, 12)}`);
    let missing = 0;
    return this.#poll(ctx, async () => {
      if (await this.#imageExists(project, sha)) {
        await ctx.log('The image is in Amazon ECR');
        return { imageUri: `${target.repositoryUrl}:${sha}` };
      }
      const build = await Build.findOne({ project: project._id, sha }).lean();
      if (!build) return null;
      if (build.conclusion !== 'success') throw new Error(`The GitHub Actions build ended with "${build.conclusion}": ${build.url}`);
      // ECR can lag slightly behind the workflow.
      if (++missing >= 3) throw new Error('The build succeeded but published no image. Is ECR publishing turned on in GitHub?');
      return null;
    });
  }

  async #imageExists(project, tag) {
    const { ecr, target } = this.#aws(project);
    try {
      await ecr.send(new DescribeImagesCommand({ repositoryName: repositoryName(target), imageIds: [{ imageTag: tag }] }));
      return true;
    } catch (err) {
      if (err.name === 'ImageNotFoundException') return false;
      throw err;
    }
  }

  async #newestImage(project) {
    const { ecr, target } = this.#aws(project);
    const images = [];
    let nextToken;
    do {
      const page = await ecr.send(new DescribeImagesCommand({
        repositoryName: repositoryName(target), filter: { tagStatus: 'TAGGED' }, nextToken,
      }));
      images.push(...page.imageDetails ?? []);
      nextToken = page.nextToken;
    } while (nextToken);
    images.sort((a, b) => b.imagePushedAt - a.imagePushedAt);
    const tag = images.flatMap((i) => i.imageTags ?? []).find((t) => COMMIT_TAG.test(t));
    if (!tag) throw new Error('No published image was found in Amazon ECR. Run the GitHub Actions build first.');
    return tag;
  }

  /** Finds a release that was started outside DeployHub, such as Terraform's initial image. */
  async findLive(project) {
    const weights = await this.#weights(project);
    const slot = weights.green > weights.blue ? 'green' : 'blue';
    const service = await this.#service(project, slot);
    if (!service.desiredCount) return null;
    return { slot, imageUri: await this.#imageOf(project, service.taskDefinition) };
  }

  async deployCandidate(ctx) {
    const { project, slot } = ctx;
    const { ecs, target } = this.#aws(project);

    // Both groups must stay in the rule, or AWS does not check the health of the idle one.
    await this.#weights(project);
    const desiredCount = ctx.previous ? Math.max(1, (await this.#service(project, ctx.previous.slot)).desiredCount) : 1;

    // The newest revision carries any settings changed through Terraform. Only the image is replaced.
    const { taskDefinition: base } = await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: target.taskFamily }));
    const definition = Object.fromEntries(TASK_FIELDS.filter((f) => base[f] !== undefined).map((f) => [f, base[f]]));
    const container = definition.containerDefinitions.find((c) => c.name === CONTAINER);
    if (!container) throw new Error(`Task definition ${target.taskFamily} has no container named "${CONTAINER}"`);
    definition.containerDefinitions = definition.containerDefinitions.map((c) => (c === container ? { ...c, image: ctx.imageUri } : c));

    ctx.signal?.throwIfAborted();
    const { taskDefinition: created } = await ecs.send(new RegisterTaskDefinitionCommand(definition));
    await ctx.log(`Registered task definition ${created.family}:${created.revision}`);

    ctx.signal?.throwIfAborted();
    const service = target.services[slot];
    await ecs.send(new UpdateServiceCommand({
      cluster: target.cluster, service, taskDefinition: created.taskDefinitionArn, desiredCount, forceNewDeployment: true,
    }));
    await ctx.log(`Starting ${desiredCount} ${desiredCount === 1 ? 'task' : 'tasks'} in ${service}`);

    let progress;
    await this.#poll(ctx, async () => {
      const current = await this.#service(project, slot);
      const release = current.deployments?.find((d) => d.status === 'PRIMARY');
      if (release?.taskDefinition !== created.taskDefinitionArn) return null; // ECS has not caught up yet
      if (release.rolloutState === 'FAILED') throw new Error(`ECS could not start the tasks: ${release.rolloutStateReason}`);

      // Wait for the first verdict on every new task. Judging it is the validation step's job.
      const targets = await this.#targets(project, slot);
      const decided = targets.filter((t) => ['healthy', 'unhealthy'].includes(t.TargetHealth.State)).length;
      const line = `${release.runningCount} of ${desiredCount} tasks running, ${decided} checked by the load balancer`;
      if (line !== progress) await ctx.log(progress = line);
      return release.runningCount >= desiredCount && decided >= desiredCount && decided === targets.length;
    });
  }

  async checkHealth(ctx) {
    const targets = await this.#targets(ctx.project, ctx.slot);
    const healthy = targets.filter((t) => t.TargetHealth.State === 'healthy');
    const problem = targets.find((t) => t.TargetHealth.State !== 'healthy')?.TargetHealth;
    const summary = targets.length ? `${healthy.length} of ${targets.length} tasks healthy` : 'no tasks are registered';
    return {
      healthy: targets.length > 0 && healthy.length === targets.length,
      detail: problem ? `${summary} (${problem.Description ?? problem.Reason ?? problem.State})` : summary,
    };
  }

  async switchTraffic(ctx) {
    await this.#sendTrafficTo(ctx, ctx.slot);
  }

  async rollback(ctx) {
    // Traffic first: users must recover before anything is stopped.
    if (ctx.previous) await this.#sendTrafficTo(ctx, ctx.previous.slot);
    await this.#stop(ctx, ctx.slot);
  }

  async retire(ctx) {
    if (ctx.previous) await this.#stop(ctx, ctx.previous.slot);
  }

  async #sendTrafficTo(ctx, slot) {
    const { elb, target } = this.#aws(ctx.project);
    await elb.send(new ModifyRuleCommand({
      RuleArn: target.listenerRuleArn,
      Actions: [{
        Type: 'forward',
        ForwardConfig: {
          TargetGroups: [
            { TargetGroupArn: target.targetGroupArns[slot], Weight: 100 },
            { TargetGroupArn: target.targetGroupArns[otherSlot(slot)], Weight: 0 },
          ],
        },
      }],
    }));
    await ctx.log(`Load balancer sends 100% of traffic to ${slot}`);
  }

  async #stop(ctx, slot) {
    const { ecs, target } = this.#aws(ctx.project);
    await ecs.send(new UpdateServiceCommand({ cluster: target.cluster, service: target.services[slot], desiredCount: 0 }));
    await ctx.log(`Stopping tasks in ${target.services[slot]}`);
  }

  async #service(project, slot) {
    const { ecs, target } = this.#aws(project);
    const name = target.services[slot];
    const { services } = await ecs.send(new DescribeServicesCommand({ cluster: target.cluster, services: [name] }));
    if (services?.[0]?.status !== 'ACTIVE') throw new Error(`ECS service ${name} was not found. Is the environment switched on in Terraform?`);
    return services[0];
  }

  async #imageOf(project, taskDefinitionArn) {
    const { ecs } = this.#aws(project);
    const { taskDefinition } = await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: taskDefinitionArn }));
    return taskDefinition.containerDefinitions.find((c) => c.name === CONTAINER)?.image;
  }

  /** Targets that are not already on their way out. */
  async #targets(project, slot) {
    const { elb, target } = this.#aws(project);
    const { TargetHealthDescriptions } = await elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: target.targetGroupArns[slot] }));
    return (TargetHealthDescriptions ?? []).filter((t) => t.TargetHealth.State !== 'draining');
  }

  async #weights(project) {
    const { elb, target } = this.#aws(project);
    const { Rules } = await elb.send(new DescribeRulesCommand({ RuleArns: [target.listenerRuleArn] }));
    const groups = Rules?.[0]?.Actions?.find((a) => a.Type === 'forward')?.ForwardConfig?.TargetGroups ?? [];
    const weight = (slot) => groups.find((g) => g.TargetGroupArn === target.targetGroupArns[slot])?.Weight;
    const weights = { blue: weight('blue'), green: weight('green') };
    if (weights.blue === undefined || weights.green === undefined) {
      throw new Error('The load balancer rule must contain both target groups. Apply Terraform to restore it.');
    }
    return weights;
  }
}

/** "123.dkr.ecr.region.amazonaws.com/deployhub/app" -> "deployhub/app" */
const repositoryName = (target) => target.repositoryUrl.slice(target.repositoryUrl.indexOf('/') + 1);
