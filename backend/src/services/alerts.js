import { Alert, Deployment } from '../models/index.js';

/** Records what a person should know, and passes it on when the driver can (email through Amazon SNS). */
export class Alerts {
  constructor({ engine }) {
    this.engine = engine;
    engine.on('finished', (project, { _id }) => {
      this.#released(project, _id).catch((err) => console.error('Could not record an alert:', err.message));
    });
  }

  async #released(project, id) {
    const d = await Deployment.findById(id).lean();
    if (!d) return;
    const recovery = d.trigger === 'recovery';
    if (d.status === 'succeeded') {
      if (recovery) await this.send(project, { level: 'good', title: `Version ${d.version} replaced the broken release`, detail: 'It passed its health checks and receives all traffic.', deployment: id });
      return;
    }
    const outcome = d.status === 'rolled_back' ? 'was rolled back' : 'failed';
    await this.send(project, {
      level: d.status === 'rolled_back' && !recovery ? 'warning' : 'critical',
      title: `${recovery ? 'Recovery as version' : 'Version'} ${d.version} ${outcome}`,
      detail: d.failure?.reason ?? 'No reason was recorded',
      deployment: id,
    });
  }

  async send(project, { level, title, detail, deployment }) {
    const alert = await Alert.create({ project: project._id, at: new Date(), level, title, detail, deployment });
    try {
      const sent = await this.engine.driver.notify?.(project, { subject: `DeployHub: ${project.name}: ${title}`, message: `${title}\n\n${detail}` });
      if (sent) await Alert.updateOne({ _id: alert._id }, { delivery: 'sent' });
    } catch (err) {
      console.error('Could not send an alert:', err.message);
      await Alert.updateOne({ _id: alert._id }, { delivery: 'failed' });
    }
  }
}
