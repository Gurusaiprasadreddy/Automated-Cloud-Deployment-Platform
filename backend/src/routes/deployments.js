import { Router } from 'express';
import mongoose from 'mongoose';
import { HttpError } from '../middleware/errors.js';
import { Deployment, DeploymentLog, TERMINAL } from '../models/index.js';
import { findProject } from './projects.js';

async function findDeployment(req) {
  const { id } = req.params;
  const deployment = mongoose.isValidObjectId(id) && await Deployment.findById(id);
  if (!deployment) throw new HttpError(404, 'Deployment not found');
  const project = await findProject(req, deployment.project).catch(() => {
    throw new HttpError(404, 'Deployment not found');
  });
  return { deployment, project };
}

const presentLog = ({ seq, at, level, stage, message }) => ({ seq, at, level, stage, message });

export function deploymentRoutes({ engine }) {
  const router = Router();

  router.get('/:id', async (req, res) => {
    const { deployment, project } = await findDeployment(req);
    res.json({ deployment, project: { _id: project._id, name: project.name } });
  });

  /** Releases an earlier successful version again, reusing its image. This is the manual rollback. */
  router.post('/:id/redeploy', async (req, res) => {
    const { deployment, project } = await findDeployment(req);
    if (deployment.status !== 'succeeded') throw new HttpError(409, 'Only successful releases can be deployed again');
    if (deployment.driver !== engine.driver.name) throw new HttpError(409, `This version was released on the ${deployment.driver} driver`);
    const created = await engine.enqueue(project._id, {
      trigger: 'redeploy',
      triggeredBy: req.user.name,
      sourceVersion: deployment.version,
      imageUri: deployment.imageUri,
      commit: deployment.commit,
      ...(engine.driver.name === 'simulated' && { scenario: 'healthy' }),
    });
    res.status(202).json({ deployment: created });
  });

  /** Server-Sent Events: stored logs first, then live logs and status changes. */
  router.get('/:id/events', async (req, res) => {
    const { deployment } = await findDeployment(req);
    const channel = `deployment:${deployment._id}`;
    let lastSeq = Number(req.get('Last-Event-ID')) || 0;
    let backlog = []; // holds live events until the stored logs have been sent

    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();

    const send = ({ type, data }) => {
      if (type === 'log') {
        if (data.seq <= lastSeq) return;
        lastSeq = data.seq;
        res.write(`id: ${data.seq}\n`);
      }
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      // Tells the browser to stop reconnecting.
      if (type === 'status' && TERMINAL.includes(data.status)) res.end('event: end\ndata: {}\n\n');
    };
    const listener = (event) => (backlog ? backlog.push(event) : send(event));
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
    engine.on(channel, listener);
    res.on('close', () => {
      clearInterval(heartbeat);
      engine.off(channel, listener);
    });

    // Status is read after subscribing, so a change in between is not missed.
    const current = await Deployment.findById(deployment._id).lean();
    const logs = await DeploymentLog.find({ deployment: deployment._id, seq: { $gt: lastSeq } }).sort({ seq: 1 }).lean();
    for (const log of logs) send({ type: 'log', data: presentLog(log) });
    const held = backlog;
    backlog = null;
    if (current) send({ type: 'status', data: { status: current.status, at: current.stages.at(-1)?.at } });
    for (const event of held) if (!res.writableEnded) send(event);
  });

  return router;
}
