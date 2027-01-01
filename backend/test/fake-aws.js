/** A small in-memory AWS. It keeps state, so tests can check where traffic really goes. */
const ACCOUNT = 'ap-south-1:123456789012';
export const target = {
  cluster: 'deployhub-dev',
  services: { blue: 'sample-app-dev-blue', green: 'sample-app-dev-green' },
  target_group_arns: {
    blue: `arn:aws:elasticloadbalancing:${ACCOUNT}:targetgroup/sample-app-dev-blue/aaaa`,
    green: `arn:aws:elasticloadbalancing:${ACCOUNT}:targetgroup/sample-app-dev-green/bbbb`,
  },
  listener_rule_arn: `arn:aws:elasticloadbalancing:${ACCOUNT}:listener-rule/app/deployhub-dev/1/2/3`,
  task_family: 'sample-app-dev',
  repository_url: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/deployhub/sample-app',
  log_group: '/deployhub/sample-app-dev',
  max_tasks: 3,
};
export const awsFields = {
  cluster: target.cluster, services: target.services, targetGroupArns: target.target_group_arns,
  listenerRuleArn: target.listener_rule_arn, taskFamily: target.task_family, repositoryUrl: target.repository_url,
  maxTasks: target.max_tasks,
};
export const sha = (digit) => String(digit).repeat(40);
const error = (name, message = name) => Object.assign(new Error(message), { name });

export class FakeAws {
  calls = [];
  images = new Map(); // tag -> behaviour: 'healthy' | 'unhealthy' | 'crash' | 'exit' | 'no-start'
  weights = { blue: 100, green: 0 };
  services = { blue: { desired: 0, revision: 1 }, green: { desired: 0, revision: 1 } };
  revisions = [this.#definition('none')];
  outage = []; // moments when the slot with traffic had no healthy task, once something is live
  watch = false;
  messages = []; // sent through SNS
  metrics = {}; // query id -> [[time, value]]
  metricQueries = [];
  offline = false; // true: no request reaches AWS, as when DeployHub loses its connection
  mixed = []; // traffic switches to a slot that still ran tasks of an older version
  scaling = { blue: { min: 0, on: false }, green: { min: 0, on: false } };
  starting = 0; // tasks of the slot with traffic that automatic scaling has just added
  failing = 0; // tasks of an otherwise healthy slot that fail their checks

  createClients = (region) => {
    this.region = region;
    const client = { send: async (command) => this.#handle(command.constructor.name.replace('Command', ''), command.input) };
    return { ecs: client, elb: client, ecr: client, cloudwatch: client, logs: client, sns: client, scaling: client };
  };

  publish(tag, behaviour = 'healthy') { this.images.set(tag, behaviour); }
  image(slot) { return this.revisions[this.services[slot].revision - 1].containerDefinitions[0].image.split(':').at(-1); }
  traffic() { return this.weights.blue ? 'blue' : 'green'; }

  #definition(tag) {
    return {
      family: target.task_family, cpu: '256', memory: '512', networkMode: 'awsvpc', executionRoleArn: 'arn:aws:iam::123456789012:role/x',
      containerDefinitions: [{ name: 'app', image: `${target.repository_url}:${tag}`, environment: [{ name: 'PORT', value: '3000' }] }],
    };
  }
  #arn = (revision) => `arn:aws:ecs:${ACCOUNT}:task-definition/${target.task_family}:${revision}`;
  #describe = (revision) => ({
    ...this.revisions[revision - 1], revision, taskDefinitionArn: this.#arn(revision), status: 'ACTIVE', registeredBy: 'someone', compatibilities: ['FARGATE'],
  });
  #slotOf = (names, value) => Object.keys(names).find((slot) => names[slot] === value);
  healthy(slot) {
    const behaviour = this.images.get(this.image(slot));
    return behaviour === 'healthy' || (['crash', 'exit'].includes(behaviour) && !this.weights[slot]);
  }

  async #handle(name, input) {
    if (this.offline) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}.amazonaws.com`), { code: 'ENOTFOUND' });
    this.calls.push(name);
    if (this.fail?.[name]) throw this.fail[name];
    const result = this.#respond(name, input);
    const slot = this.traffic();
    if (this.watch && !(this.services[slot].desired && this.healthy(slot))) this.outage.push(name);
    return result;
  }

  #respond(name, input) {
    switch (name) {
      case 'DescribeImages': {
        const details = [...this.images.keys()].map((tag, i) => ({ imageTags: [tag], imagePushedAt: new Date(Date.UTC(2027, 0, 1, 0, 0, i)) }));
        if (!input.imageIds) return { imageDetails: details };
        if (!this.images.has(input.imageIds[0].imageTag)) throw error('ImageNotFoundException');
        return { imageDetails: details.filter((d) => d.imageTags[0] === input.imageIds[0].imageTag) };
      }
      case 'DescribeTaskDefinition': {
        const revision = input.taskDefinition === target.task_family ? this.revisions.length : Number(input.taskDefinition.split(':').at(-1));
        return { taskDefinition: this.#describe(revision) };
      }
      case 'RegisterTaskDefinition':
        // The real API rejects the read-only fields that DescribeTaskDefinition returns.
        for (const field of ['revision', 'taskDefinitionArn', 'status', 'registeredBy', 'compatibilities']) {
          if (field in input) throw error('ClientException', `Unknown parameter ${field}`);
        }
        this.revisions.push(input);
        return { taskDefinition: this.#describe(this.revisions.length) };
      case 'DescribeServices': {
        const slot = this.#slotOf(target.services, input.services[0]);
        const s = this.services[slot];
        if (!s) return { services: [], failures: [{ reason: 'MISSING' }] };
        const broken = this.images.get(this.image(slot)) === 'no-start';
        if (s.old && --s.old.polls < 0) delete s.old;
        return {
          services: [{
            status: 'ACTIVE', desiredCount: s.desired, taskDefinition: this.#arn(s.revision),
            deployments: [{
              status: 'PRIMARY', taskDefinition: this.#arn(s.revision), runningCount: broken ? 0 : s.desired,
              rolloutState: broken ? 'FAILED' : 'COMPLETED', rolloutStateReason: broken ? 'ECS deployment circuit breaker: tasks failed to start.' : '',
            }, ...(s.old ? [{ status: 'ACTIVE', taskDefinition: this.#arn(s.old.revision), runningCount: s.old.running, pendingCount: 0 }] : [])],
          }],
        };
      }
      case 'UpdateService': {
        const s = this.services[this.#slotOf(target.services, input.service)];
        const revision = input.taskDefinition ? Number(input.taskDefinition.split(':').at(-1)) : s.revision;
        // As on real AWS: the replaced version stays for a while, and is scaled up together with the new one.
        if (revision !== s.revision) s.old = { revision: s.revision, polls: 5 };
        if (s.old) s.old.running = input.desiredCount;
        Object.assign(s, { desired: input.desiredCount, revision });
        return {};
      }
      case 'DescribeTargetHealth': {
        const slot = this.#slotOf(target.target_group_arns, input.TargetGroupArn);
        const TargetHealth = this.healthy(slot) ? { State: 'healthy' } : { State: 'unhealthy', Description: 'Health checks failed with these codes: [503]' };
        return { TargetHealthDescriptions: [
          // A task that exited is deregistered, and its replacement is not checked yet.
          ...Array.from({ length: this.images.get(this.image(slot)) === 'exit' && this.weights[slot] ? 0 : this.services[slot].desired }, (_, i) => ({ TargetHealth: i < this.failing ? { State: 'unhealthy' } : TargetHealth })),
          ...Array.from({ length: this.services[slot].old?.running ?? 0 }, () => ({ TargetHealth: { State: 'healthy' } })),
          ...Array.from({ length: this.weights[slot] ? this.starting : 0 }, () => ({ TargetHealth: { State: 'initial', Reason: 'Elb.RegistrationInProgress' } })),
          { TargetHealth: { State: 'draining' } }, // leftovers must be ignored
        ] };
      }
      case 'DescribeRules':
        return { Rules: [{ Actions: [{ Type: 'forward', ForwardConfig: { TargetGroups: Object.keys(this.weights).map((slot) => ({
          TargetGroupArn: target.target_group_arns[slot], Weight: this.weights[slot],
        })) } }] }] };
      case 'ModifyRule':
        this.weights = {};
        for (const g of input.Actions[0].ForwardConfig.TargetGroups) this.weights[this.#slotOf(target.target_group_arns, g.TargetGroupArn)] = g.Weight;
        if (this.services[this.traffic()].old?.running) this.mixed.push(this.traffic());
        this.onSwitch?.();
        return {};
      case 'RegisterScalableTarget': {
        const slot = this.#slotOf(target.services, input.ResourceId.split('/')[2]);
        this.scaling[slot] = { min: input.MinCapacity, on: !input.SuspendedState.DynamicScalingInSuspended && !input.SuspendedState.DynamicScalingOutSuspended };
        // As on real AWS: every update moves the task count into the allowed range, also while suspended.
        this.services[slot].desired = Math.max(this.services[slot].desired, input.MinCapacity);
        return {};
      }
      case 'Publish':
        if (!/^[\x20-\x7e]{1,99}$/.test(input.Subject)) throw error('InvalidParameterException', 'Invalid parameter: Subject');
        this.messages.push(input);
        return {};
      case 'GetMetricData': {
        this.metricQueries = input.MetricDataQueries;
        const results = input.MetricDataQueries.map(({ Id }) => ({
          Id, Timestamps: (this.metrics[Id] ?? []).map((p) => p[0]), Values: (this.metrics[Id] ?? []).map((p) => p[1]),
        }));
        // Two pages, as the real API may return.
        return input.NextToken ? { MetricDataResults: results.slice(1) } : { MetricDataResults: results.slice(0, 1), NextToken: 'more' };
      }
      case 'DescribeLogStreams':
        return { logStreams: [{ logStreamName: 'task/app/b' }, { logStreamName: 'task/app/a' }] };
      case 'GetLogEvents':
        return { events: input.logStreamName.endsWith('a') ? [{ timestamp: 1, message: 'one' }, { timestamp: 3, message: 'three' }] : [{ timestamp: 2, message: 'two' }] };
      default:
        throw new Error(`Unexpected AWS call: ${name}`);
    }
  }
}
