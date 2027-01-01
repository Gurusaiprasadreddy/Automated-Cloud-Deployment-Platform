import { describeCommit } from '../github-integration/commits.js';
import { Deployment, Project } from '../models/index.js';

/**
 * Releases each new image that GitHub Actions publishes, so that a push reaches users without a webhook.
 * It only sends requests, and therefore works on a computer that GitHub cannot reach.
 *
 * The newest image already seen is saved with the project. Images published while DeployHub was stopped are
 * released at the next start, and a version that failed is not tried again.
 */
export class ImageWatcher {
  #states = new Map(); // projectId -> { checkedAt, error }
  #timer = null;
  #stopped = true;

  constructor({ engine, intervalMs = 30_000, describe = describeCommit }) {
    Object.assign(this, { engine, intervalMs, describe });
  }

  start() {
    if (!this.engine.driver.newestImage) return;
    this.#stopped = false;
    const loop = async () => {
      await this.tick().catch((err) => console.error('Looking for new images failed:', err.message));
      if (!this.#stopped) this.#timer = setTimeout(loop, this.intervalMs);
    };
    loop();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  /** What the dashboard shows. Null until the first check. */
  status(projectId) {
    return this.#states.get(String(projectId)) ?? null;
  }

  async tick() {
    const projects = await Project.find({ 'aws.listenerRuleArn': { $type: 'string' } });
    await Promise.all(projects.map(async (project) => {
      let error = null;
      try {
        await this.#check(project);
      } catch (err) {
        error = err.message;
      }
      this.#states.set(String(project._id), { checkedAt: new Date(), error });
    }));
  }

  async #check(project) {
    const newest = await this.engine.driver.newestImage(project);
    const seen = project.seenImage?.pushedAt;
    if (!seen) {
      // First look: what is there already was published before DeployHub was asked to release anything.
      await this.#remember(project, newest ?? { pushedAt: new Date(0) });
      return;
    }
    if (!newest || newest.pushedAt <= seen) return;
    if (project.autoDeploy && !await this.#released(project, newest)) {
      await this.engine.enqueue(project._id, {
        trigger: 'push',
        commit: { sha: newest.sha, ...await this.describe(project.repo.fullName, newest.sha) },
        deliveryId: deliveryId(newest),
      });
    }
    // Last, so that a crash before this line cannot lose the release. The check above prevents a second one.
    await this.#remember(project, newest);
  }

  /** A webhook or a person may have been faster. */
  #released(project, image) {
    return Deployment.exists({ project: project._id, driver: this.engine.driver.name, $or: [{ deliveryId: deliveryId(image) }, { 'commit.sha': image.sha }] });
  }

  #remember(project, { sha, pushedAt }) {
    // Not if the project was pointed at another repository meanwhile.
    return Project.updateOne({ _id: project._id, 'aws.repositoryUrl': project.aws.repositoryUrl }, { seenImage: { sha, pushedAt } });
  }
}

const deliveryId = (image) => `image:${image.sha}`;
