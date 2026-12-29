import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { HttpError, parse } from '../middleware/errors.js';
import { Deployment, DeploymentLog, Project, SCENARIOS, TERMINAL } from '../models/index.js';
import { deploymentStats } from '../services/analytics.js';
import { encrypt, generateSecret } from '../services/crypto.js';

const int = (min, max) => z.number().int().min(min).max(max);

const projectSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  repo: z.strictObject({
    fullName: z.string().trim().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, 'Use the form owner/repository'),
    branch: z.string().trim().min(1).max(200).default('main'),
  }),
  containerPort: int(1, 65535).default(3000),
  health: z.strictObject({
    path: z.string().trim().max(200).regex(/^\/\S*$/, 'Must start with / and contain no spaces').default('/health'),
    intervalSeconds: int(1, 60).default(2),
    healthyThreshold: int(1, 10).default(3),
    unhealthyThreshold: int(1, 10).default(3),
    maxAttempts: int(1, 60).default(6),
    bakeSeconds: int(1, 1800).default(10),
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

const duplicateName = (err) => {
  if (err.code === 11000) throw new HttpError(409, 'You already have a project with this name');
  throw err;
};

/** Loads a project owned by the signed-in user. Someone else's project looks like a missing one. */
export async function findProject(req, id) {
  const project = mongoose.isValidObjectId(id) && await Project.findOne({ _id: id, owner: req.user._id });
  if (!project) throw new HttpError(404, 'Project not found');
  return project;
}

const present = (project) => {
  const { webhookSecret, ...rest } = project.toObject();
  return rest;
};

export function projectRoutes({ config, engine }) {
  const router = Router();
  const webhook = (project, secret) => ({
    url: `${config.PUBLIC_URL.replace(/\/$/, '')}/api/webhooks/github/${project._id}`,
    ...(secret && { secret }),
  });

  router.get('/', async (req, res) => {
    const projects = await Project.find({ owner: req.user._id }).sort({ name: 1 });
    const ids = projects.map((p) => p._id);
    const [stats, latest] = await Promise.all([
      deploymentStats(ids),
      Promise.all(ids.map((id) => Deployment.findOne({ project: id }).sort({ version: -1 }))),
    ]);
    res.json({ projects: projects.map((p, i) => ({ ...present(p), latest: latest[i] })), stats });
  });

  router.post('/', async (req, res) => {
    const input = parse(projectSchema, req.body);
    const secret = generateSecret();
    const project = await Project.create({
      ...input,
      owner: req.user._id,
      webhookSecret: encrypt(secret, config.ENCRYPTION_KEY),
    }).catch(duplicateName);
    // The only time the secret is readable. Rotate it if it is lost.
    res.status(201).json({ project: present(project), webhook: webhook(project, secret) });
  });

  router.get('/:id', async (req, res) => {
    const project = await findProject(req, req.params.id);
    res.json({
      project: present(project),
      webhook: webhook(project),
      stats: await deploymentStats([project._id]),
      driver: engine.driver.name,
    });
  });

  router.put('/:id', async (req, res) => {
    const project = await findProject(req, req.params.id);
    project.set(parse(projectSchema, req.body));
    await project.save().catch(duplicateName);
    res.json({ project: present(project) });
  });

  router.delete('/:id', async (req, res) => {
    const project = await findProject(req, req.params.id);
    if (await Deployment.exists({ project: project._id, status: { $nin: TERMINAL } })) {
      throw new HttpError(409, 'Wait for the running and queued deployments to finish first');
    }
    const ids = await Deployment.distinct('_id', { project: project._id });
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
    const deployment = await engine.enqueue(project._id, {
      trigger: 'manual',
      triggeredBy: req.user.name,
      ...(engine.driver.name === 'simulated' && { scenario }),
    });
    res.status(202).json({ deployment });
  });

  return router;
}
