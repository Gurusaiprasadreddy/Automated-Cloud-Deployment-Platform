import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationAutoScalingClient, RegisterScalableTargetCommand } from '@aws-sdk/client-application-auto-scaling';
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient, DescribeLogStreamsCommand, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { DescribeImagesCommand, ECRClient } from '@aws-sdk/client-ecr';
import {
  DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, RegisterTaskDefinitionCommand, UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import {
  DescribeRulesCommand, DescribeTargetHealthCommand, ElasticLoadBalancingV2Client, ModifyRuleCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { Build } from '../../models/index.js';
import { isConnectionError } from '../connection.js';

const CONTAINER = 'app'; // name used by the Terraform app module
const COMMIT_TAG = /^[0-9a-f]{40}$/;

// The parts of a described task definition that may be sent back when registering a new revision.
const TASK_FIELDS = [
  'family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'containerDefinitions', 'volumes', 'placementConstraints',
  'requiresCompatibilities', 'cpu', 'memory', 'runtimePlatform', 'ephemeralStorage', 'pidMode', 'ipcMode', 'proxyConfiguration',
];

const sum = (a, b) => a + b;
// During a release both slots report. Counts are added; for the rest the worse slot is shown.
// `loadBalancerName` adds answers the load balancer gives itself, such as 502 and 503 when no task works.
const METRICS = [
  { id: 'requests', label: 'Requests', unit: 'per minute', namespace: 'AWS/ApplicationELB', name: 'RequestCount', stat: 'Sum', merge: sum },
  { id: 'errors', label: 'Server errors', unit: 'per minute', namespace: 'AWS/ApplicationELB', name: 'HTTPCode_Target_5XX_Count', stat: 'Sum', merge: sum, loadBalancerName: 'HTTPCode_ELB_5XX_Count' },
  { id: 'latency', label: 'Response time, 95th percentile', unit: 'ms', namespace: 'AWS/ApplicationELB', name: 'TargetResponseTime', stat: 'p95', merge: Math.max, scale: 1000 },
  { id: 'tasks', label: 'Healthy tasks', unit: '', namespace: 'AWS/ApplicationELB', name: 'HealthyHostCount', stat: 'Maximum', merge: sum },
  { id: 'cpu', label: 'CPU', unit: '%', namespace: 'AWS/ECS', name: 'CPUUtilization', stat: 'Average', merge: Math.max },
  { id: 'memory', label: 'Memory', unit: '%', namespace: 'AWS/ECS', name: 'MemoryUtilization', stat: 'Average', merge: Math.max },
];
const METRICS_CACHE_MS = 55_000; // CloudWatch charges for every metric read, and has one value a minute

// Without limits, a dropped connection can keep a health check waiting for more than a minute.
const requestHandler = { connectionTimeout: 5000, requestTimeout: 10_000, throwOnRequestTimeout: true };

function defaultClients(region) {
  const options = { region, requestHandler };
  return {
    ecs: new ECSClient(options),
    elb: new ElasticLoadBalancingV2Client(options),
    ecr: new ECRClient(options),
    cloudwatch: new CloudWatchClient(options),
    logs: new CloudWatchLogsClient(options),
    sns: new SNSClient(options),
    scaling: new ApplicationAutoScalingClient(options),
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
  recoveryGraceMs = 180_000; // ECS replaces failed tasks itself, which usually takes a minute or two
  #clients = new Map();
  #metrics = new Map(); // projectId -> { at, charts }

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

  /** Calls `check` until it returns a value, also through a lost connection. The engine aborts the signal when the step runs out of time. */
  async #poll(ctx, check) {
    const { signal } = ctx;
    for (;;) {
      signal?.throwIfAborted();
      const result = await check().catch((err) => {
        if (!isConnectionError(err)) throw err;
        return null;
      });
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
      const newest = await this.newestImage(project);
      if (!newest) throw new Error('No published image was found in Amazon ECR. Run the GitHub Actions build first.');
      await ctx.log(`Using the newest published image, commit ${newest.sha.slice(0, 12)}`);
      return { imageUri: `${target.repositoryUrl}:${newest.sha}`, commit: { sha: newest.sha } };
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

  async newestImage(project) {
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
    return images
      .map((i) => ({ sha: i.imageTags?.find((t) => COMMIT_TAG.test(t)), pushedAt: i.imagePushedAt }))
      .filter((i) => i.sha)
      .sort((a, b) => b.pushedAt - a.pushedAt)[0] ?? null;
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
    // Two steps: ECS scales the replaced version up together with the new one while it still knows both.
    await ecs.send(new UpdateServiceCommand({
      cluster: target.cluster, service, taskDefinition: created.taskDefinitionArn, desiredCount: 0, forceNewDeployment: true,
    }));
    const isNew = (d) => d.taskDefinition === created.taskDefinitionArn;
    await this.#poll(ctx, async () => {
      const { deployments } = await this.#service(project, slot);
      return deployments.length > 0 && deployments.every(isNew);
    });
    ctx.signal?.throwIfAborted();
    await ecs.send(new UpdateServiceCommand({ cluster: target.cluster, service, desiredCount }));
    await ctx.log(`Starting ${desiredCount} ${desiredCount === 1 ? 'task' : 'tasks'} in ${service}`);

    let progress;
    await this.#poll(ctx, async () => {
      const current = await this.#service(project, slot);
      const release = current.deployments?.find((d) => d.status === 'PRIMARY');
      if (!release || !current.deployments.every(isNew)) return null; // ECS has not caught up yet
      if (release.rolloutState === 'FAILED') throw new Error(`ECS could not start the tasks: ${release.rolloutStateReason}`);

      // Wait for the first verdict on every new task. Judging it is the validation step's job.
      const targets = await this.#targets(project, slot);
      const decided = targets.filter((t) => ['healthy', 'unhealthy'].includes(t.TargetHealth.State)).length;
      const line = `${release.runningCount} of ${desiredCount} tasks running, ${decided} checked by the load balancer`;
      if (line !== progress) await ctx.log(progress = line);
      return release.runningCount >= desiredCount && decided === desiredCount && targets.length === desiredCount;
    });
  }

  async checkHealth(ctx) {
    const targets = await this.#targets(ctx.project, ctx.slot);
    const healthy = targets.filter((t) => t.TargetHealth.State === 'healthy');
    // Tasks that automatic scaling has just added are not judged yet. Before the switch every task must have a verdict.
    const counted = ctx.deployment?.status === 'baking' ? targets.filter((t) => t.TargetHealth.State !== 'initial') : targets;
    const problem = counted.find((t) => t.TargetHealth.State !== 'healthy')?.TargetHealth;
    const summary = targets.length ? `${healthy.length} of ${targets.length} tasks healthy` : 'no tasks are registered';
    // A live service still works while ECS replaces one of several tasks. A new version must be healthy completely.
    const enough = ctx.watching ? 1 : counted.length;
    return {
      healthy: healthy.length > 0 && healthy.length >= enough,
      // The load balancer has already checked twice, so this needs no second opinion.
      certain: targets.every((t) => t.TargetHealth.State === 'unhealthy'),
      detail: problem ? `${summary} (${problem.Description ?? problem.Reason ?? problem.State})` : summary,
    };
  }

  async switchTraffic(ctx) {
    await this.#sendTrafficTo(ctx, ctx.slot);
  }

  async afterSwitch(ctx) {
    await this.#scaleOnly(ctx, ctx.slot);
  }

  async rollback(ctx) {
    // Traffic first: users must recover before anything is stopped.
    if (ctx.previous) {
      await this.#sendTrafficTo(ctx, ctx.previous.slot);
      await this.#scaleOnly(ctx, ctx.previous.slot);
    }
    await this.#stop(ctx, ctx.slot);
  }

  async retire(ctx) {
    if (ctx.previous) await this.#stop(ctx, ctx.previous.slot);
  }

  async metrics(project, { from, to }) {
    const cached = this.#metrics.get(String(project._id));
    if (cached && Date.now() - cached.at < METRICS_CACHE_MS) return cached.charts;
    const { cloudwatch, target } = this.#aws(project);
    const loadBalancer = target.listenerRuleArn.split(':listener-rule/')[1].split('/').slice(0, 3).join('/');
    const dimensions = (namespace, slot) => (namespace === 'AWS/ECS'
      ? { ClusterName: target.cluster, ServiceName: target.services[slot] }
      : { LoadBalancer: loadBalancer, TargetGroup: target.targetGroupArns[slot].split(':').at(-1) });

    const query = (m, source, MetricName, names) => ({
      Id: `${m.id}_${source}`,
      MetricStat: {
        Metric: { Namespace: m.namespace, MetricName, Dimensions: Object.entries(names).map(([Name, Value]) => ({ Name, Value })) },
        Period: 60, Stat: m.stat,
      },
    });
    const input = {
      StartTime: from, EndTime: to, ScanBy: 'TimestampAscending',
      MetricDataQueries: METRICS.flatMap((m) => [
        query(m, 'blue', m.name, dimensions(m.namespace, 'blue')),
        query(m, 'green', m.name, dimensions(m.namespace, 'green')),
        ...(m.loadBalancerName ? [query(m, 'loadbalancer', m.loadBalancerName, { LoadBalancer: loadBalancer })] : []),
      ]),
    };
    const merged = new Map(METRICS.map((m) => [m.id, new Map()]));
    let NextToken;
    do {
      const page = await cloudwatch.send(new GetMetricDataCommand({ ...input, NextToken }));
      for (const result of page.MetricDataResults ?? []) {
        const metric = METRICS.find((m) => result.Id.startsWith(`${m.id}_`));
        const points = merged.get(metric.id);
        result.Timestamps.forEach((time, i) => {
          const at = time.getTime();
          const value = result.Values[i] * (metric.scale ?? 1);
          points.set(at, points.has(at) ? metric.merge(points.get(at), value) : value);
        });
      }
      NextToken = page.NextToken;
    } while (NextToken);
    const charts = METRICS.map(({ id, label, unit }) => ({ id, label, unit, points: [...merged.get(id)].sort((a, b) => a[0] - b[0]) }));
    this.#metrics.set(String(project._id), { at: Date.now(), charts });
    return charts;
  }

  async logs(project) {
    const { logs, target } = this.#aws(project);
    if (!target.logGroup) throw new Error('The AWS target has no log group. Paste the Terraform output under Settings again.');
    const { logStreams = [] } = await logs.send(new DescribeLogStreamsCommand({
      logGroupName: target.logGroup, orderBy: 'LastEventTime', descending: true, limit: 4,
    }));
    const pages = await Promise.all(logStreams.map((s) => logs.send(new GetLogEventsCommand({
      logGroupName: target.logGroup, logStreamName: s.logStreamName, limit: 100, startFromHead: false,
    }))));
    return pages.flatMap((p) => p.events ?? []).sort((a, b) => a.timestamp - b.timestamp).slice(-100)
      .map((e) => ({ at: new Date(e.timestamp).toISOString(), message: e.message.slice(0, 2000) }));
  }

  async notify(project, { subject, message }) {
    const { sns, target } = this.#aws(project);
    if (!target.alertsTopicArn) return false;
    await sns.send(new PublishCommand({
      TopicArn: target.alertsTopicArn,
      Subject: subject.replace(/[^\x20-\x7e]/g, ' ').slice(0, 99), // SNS accepts printable ASCII below 100 characters
      Message: message,
    }));
    return true;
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

  /** The other slot keeps its tasks for a rollback. */
  async #scaleOnly(ctx, slot) {
    await this.#setScaling(ctx, slot, true);
    await this.#setScaling(ctx, otherSlot(slot), false);
  }

  /**
   * Automatic scaling follows the traffic. Each call also moves the task count into the allowed range,
   * so the minimum of an idle slot must be 0, or AWS would start the old version there again.
   */
  async #setScaling(ctx, slot, on) {
    const { scaling, target } = this.#aws(ctx.project);
    if (!target.maxTasks) return;
    try {
      await scaling.send(new RegisterScalableTargetCommand({
        ServiceNamespace: 'ecs',
        ScalableDimension: 'ecs:service:DesiredCount',
        ResourceId: `service/${target.cluster}/${target.services[slot]}`,
        MinCapacity: on ? 1 : 0,
        SuspendedState: { DynamicScalingInSuspended: !on, DynamicScalingOutSuspended: !on, ScheduledScalingSuspended: !on },
      }));
    } catch (err) {
      if (isConnectionError(err)) throw err;
      // Visitors are served without it, so it is no reason to undo or stop a release.
      await ctx.log(`Could not turn automatic scaling ${on ? 'on' : 'off'} for ${slot}: ${err.message}`, 'warn');
    }
  }

  async #stop(ctx, slot) {
    const { ecs, target } = this.#aws(ctx.project);
    await this.#setScaling(ctx, slot, false);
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
