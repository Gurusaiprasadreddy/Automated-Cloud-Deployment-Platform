import express, { Router } from 'express';
import mongoose from 'mongoose';
import { HttpError } from '../middleware/errors.js';
import { Build, Deployment, Project } from '../models/index.js';
import { decrypt, verifySignature } from '../services/crypto.js';

const BUILD_WORKFLOW = '.github/workflows/build.yml';

/** Receives GitHub push and workflow_run webhooks. Must be mounted before express.json(): the signature covers the raw bytes. */
export function webhookRoutes({ config, engine }) {
  const router = Router();

  router.post('/github/:projectId', express.raw({ type: () => true, limit: '5mb' }), async (req, res) => {
    const { projectId } = req.params;
    const project = mongoose.isValidObjectId(projectId) && await Project.findById(projectId).select('+webhookSecret');
    const signed = project && Buffer.isBuffer(req.body)
      && verifySignature(req.body, req.get('X-Hub-Signature-256'), decrypt(project.webhookSecret, config.ENCRYPTION_KEY));
    // One answer for both cases, so callers cannot probe for project ids.
    if (!signed) throw new HttpError(401, 'Invalid signature');

    const event = req.get('X-GitHub-Event');
    if (event === 'ping') return res.json({ ok: true });
    if (!['push', 'workflow_run'].includes(event)) return res.json({ ignored: `event ${event}` });

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      throw new HttpError(400, 'Body is not JSON. Set the webhook content type to application/json.');
    }
    if (payload.repository?.full_name?.toLowerCase() !== project.repo.fullName.toLowerCase()) {
      return res.json({ ignored: 'different repository' });
    }
    if (event === 'workflow_run') {
      const run = payload.workflow_run;
      const relevant = payload.action === 'completed' && run?.event === 'push'
        && run.head_branch === project.repo.branch && run.path?.split('@')[0] === BUILD_WORKFLOW;
      if (!relevant) return res.json({ ignored: 'not a finished build of this branch' });
      // Overwrites an earlier attempt, so re-running a failed build works.
      await Build.updateOne({ project: project._id, sha: run.head_sha }, { conclusion: run.conclusion, url: run.html_url }, { upsert: true });
      return res.json({ ok: true });
    }
    if (payload.ref !== `refs/heads/${project.repo.branch}`) return res.json({ ignored: 'different branch' });
    if (payload.deleted || !payload.head_commit) return res.json({ ignored: 'no commit to deploy' });

    if (engine.driver.name === 'aws' && !project.aws?.listenerRuleArn) return res.json({ ignored: 'project has no AWS target' });

    // GitHub may deliver the same event more than once.
    const deliveryId = req.get('X-GitHub-Delivery');
    const existing = () => Deployment.findOne({ project: project._id, deliveryId });
    const duplicate = (d) => res.json({ deploymentId: d._id, duplicate: true });
    const earlier = deliveryId && await existing();
    if (earlier) return duplicate(earlier);

    const commit = payload.head_commit;
    try {
      const deployment = await engine.enqueue(project._id, {
        trigger: 'push',
        triggeredBy: payload.pusher?.name,
        commit: { sha: commit.id, message: commit.message?.split('\n')[0].slice(0, 200), author: commit.author?.name },
        deliveryId,
        ...(engine.driver.name === 'simulated' && { scenario: 'healthy' }),
      });
      res.status(202).json({ deploymentId: deployment._id });
    } catch (err) {
      if (err.code !== 11000 || !deliveryId) throw err;
      duplicate(await existing());
    }
  });

  return router;
}
