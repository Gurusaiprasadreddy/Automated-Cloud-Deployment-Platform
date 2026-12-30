import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { HttpError, parse } from '../middleware/errors.js';
import { Build, Deployment, DeploymentLog, Project, SCENARIOS, TERMINAL } from '../models/index.js';
import { deploymentStats } from '../services/analytics.js';
import { encrypt, generateSecret } from '../services/crypto.js';

const int = (min, max) => z.number().int().min(min).max(max);

/** AWS decides on health every 10 seconds, so real releases need a longer watch than simulated ones. */
export const healthDefaults = (driver) => ({
  path: '/health',
  intervalSeconds: driver === 'aws' ? 10 : 2,
  healthyThreshold: 3,
  unhealthyThreshold: driver === 'aws' ? 2 : 3,
  maxAttempts: 6,
  bakeSeconds: driver === 'aws' ? 120 : 10,
});

const arn = (service, resource) => z.string().regex(
  new RegExp(`^arn:aws:${service}:[a-z0-9-]+:\\d{12}:${resource}/[\\w/.-]+$`), `Must be the ARN of a ${resource}`);
const slots = (value) => z.object({ blue: value, green: value });
const awsName = z.string().regex(/^[\w-]{1,255}$/);

/** Accepts the JSON printed by `terraform output -json sample_app`. */
const awsSchema = z.object({
  cluster: awsName,
  services: slots(awsName),
  target_group_arns: slots(arn('elasticloadbalancing', 'targetgroup')),
  listener_rule_arn: arn('elasticloadbalancing', 'listener-rule'),
  task_family: awsName,
  repository_url: z.string().regex(/^\d{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/[\w/.-]+$/, 'Must be an ECR repository URL'),
}).transform((t) => ({
  cluster: t.cluster,
  services: t.services,
  targetGroupArns: t.target_group_arns,
  listenerRuleArn: t.listener_rule_arn,
  taskFamily: t.task_family,
  repositoryUrl: t.repository_url,
}));

const projectSchema = (defaults) => z.strictObject({
  name: z.string().trim().min(1).max(60),
  repo: z.strictObject({
    fullName: z.string().trim().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, 'Use the form owner/repository'),
    branch: z.string().trim().min(1).max(200).default('main'),
  }),
  containerPort: int(1, 65535).default(3000),
  appPath: z.string().trim().max(200)
    .regex(/^(\.|[\w][\w.-]*(\/[\w][\w.-]*)*)$/, 'Use a folder inside the repository, such as sample-app, or a dot for the top folder')
    .default('.'),
  health: z.strictObject({
    path: z.string().trim().max(200).regex(/^\/\S*$/, 'Must start with / and contain no spaces').default(defaults.path),
    intervalSeconds: int(1, 60).default(defaults.intervalSeconds),
    healthyThreshold: int(1, 10).default(defaults.healthyThreshold),
    unhealthyThreshold: int(1, 10).default(defaults.unhealthyThreshold),
    maxAttempts: int(1, 60).default(defaults.maxAttempts),
    bakeSeconds: int(1, 1800).default(defaults.bakeSeconds),
  }).refine((h) => h.maxAttempts >= h.healthyThreshold, {
    path: ['maxAttempts'],
    message: 'Must be at least the healthy threshold',
  }).prefault({}),
});

const deploySchema = z.strictObject({ scenario: z.enum(SCENARIOS).default('healthy') });
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.coerce.number().int().optional(), // return versions below this one
});

const duplicate = (err) => {
  if (err.code === 11000 && err.keyPattern?.['aws.listenerRuleArn']) throw new HttpError(409, 'Another project already releases to this AWS target');
  if (err.code === 11000) throw new HttpError(409, 'You already have a project with this name');
  throw err;
};

/** Loads a project owned by the signed-in user. Someone else's project looks like a missing one. */
export async function findProject(req, id) {
  const project = mongoose.isValidObjectId(id) && await Project.findOne({ _id: id, owner: req.user._id });
  if (!project) throw new HttpError(404, 'Project not found');
  return project;
}

export function projectRoutes({ config, engine }) {
  const router = Router();
  const driver = engine.driver.name;
  const schema = projectSchema(healthDefaults(driver));
  const present = (project) => {
    const { webhookSecret, live, aws, ...rest } = project.toObject();
    return {
      ...rest,
      live: live?.slot && (live.driver ?? 'simulated') === driver ? live : null, // a simulated release is not live on AWS
      aws: aws?.listenerRuleArn ? aws : null,
    };
  };
  const webhook = (project, secret) => ({
    url: `${config.PUBLIC_URL.replace(/\/$/, '')}/api/webhooks/github/${project._id}`,
    ...(secret && { secret }),
  });

  router.get('/', async (req, res) => {
    const projects = await Project.find({ owner: req.user._id }).sort({ name: 1 });
    const ids = projects.map((p) => p._id);
    const [stats, latest] = await Promise.all([
      deploymentStats(ids, driver),
      Promise.all(ids.map((id) => Deployment.findOne({ project: id }).sort({ version: -1 }))),
    ]);
    res.json({ projects: projects.map((p, i) => ({ ...present(p), latest: latest[i] })), stats });
  });

  router.post('/', async (req, res) => {
    const input = parse(schema, req.body);
    const secret = generateSecret();
    const project = await Project.create({
      ...input,
      owner: req.user._id,
      webhookSecret: encrypt(secret, config.ENCRYPTION_KEY),
    }).catch(duplicate);
    // The only time the secret is readable. Rotate it if it is lost.
    res.status(201).json({ project: present(project), webhook: webhook(project, secret) });
  });

  router.get('/:id', async (req, res) => {
    const project = await findProject(req, req.params.id);
    res.json({
      project: present(project),
      webhook: webhook(project),
      stats: await deploymentStats([project._id], driver),
      driver,
      scenarios: Boolean(engine.driver.supportsScenarios),
      url: project.live?.driver === driver ? await engine.driver.url?.(project) ?? null : null,
    });
  });

  router.put('/:id', async (req, res) => {
    const project = await findProject(req, req.params.id);
    project.set(parse(schema, req.body));
    await project.save().catch(duplicate);
    res.json({ project: present(project) });
  });

  router.put('/:id/aws', async (req, res) => {
    const project = await findProject(req, req.params.id);
    if (await Deployment.exists({ project: project._id, status: { $nin: TERMINAL } })) {
      throw new HttpError(409, 'Wait for the running and queued deployments to finish first');
    }
    const target = parse(awsSchema, req.body);
    // Different services: whatever was live before is not live there.
    if (project.aws?.listenerRuleArn !== target.listenerRuleArn) project.live = undefined;
    project.aws = target;
    await project.save().catch(duplicate);
    res.json({ project: present(project) });
  });

  router.delete('/:id', async (req, res) => {
    const project = await findProject(req, req.params.id);
    if (await Deployment.exists({ project: project._id, status: { $nin: TERMINAL } })) {
      throw new HttpError(409, 'Wait for the running and queued deployments to finish first');
    }
    await engine.driver.destroy?.(project);
    const ids = await Deployment.distinct('_id', { project: project._id });
    await Build.deleteMany({ project: project._id });
    await DeploymentLog.deleteMany({ deployment: { $in: ids } });
    await Deployment.deleteMany({ project: project._id });
    await project.deleteOne();
    res.status(204).end();
  });

  router.post('/:id/webhook-secret', async (req, res) => {
    const project = await findProject(req, req.params.id);
    const secret = generateSecret();
    project.webhookSecret = encrypt(secret, config.ENCRYPTION_KEY);
    await project.save();
    res.json({ webhook: webhook(project, secret) });
  });

  router.get('/:id/deployments', async (req, res) => {
    const project = await findProject(req, req.params.id);
    const { limit, before } = parse(pageSchema, req.query);
    const filter = { project: project._id, ...(before !== undefined && { version: { $lt: before } }) };
    const found = await Deployment.find(filter).sort({ version: -1 }).limit(limit + 1);
    res.json({ deployments: found.slice(0, limit), hasMore: found.length > limit });
  });

  router.post('/:id/deployments', async (req, res) => {
    const project = await findProject(req, req.params.id);
    const { scenario } = parse(deploySchema, req.body);
    if (driver === 'aws' && !project.aws?.listenerRuleArn) throw new HttpError(409, 'Add the AWS target under Settings first');
    const deployment = await engine.enqueue(project._id, {
      trigger: 'manual',
      triggeredBy: req.user.name,
      ...(engine.driver.supportsScenarios && { scenario }),
    });
    res.status(202).json({ deployment });
  });

  return router;
}
