import { useState } from 'react';
import { ErrorNote, Field } from './ui.jsx';

export const blankProject = (health) => ({ name: '', repo: { fullName: '', branch: 'main' }, containerPort: 3000, appPath: '.', autoRecover: true, autoDeploy: true, health });

const HEALTH_NUMBERS = [
  ['intervalSeconds', 'Seconds between checks', 60],
  ['maxAttempts', 'Checks before giving up', 60],
  ['healthyThreshold', 'Passes in a row to go live', 10],
  ['unhealthyThreshold', 'Failures in a row to roll back', 10],
  ['bakeSeconds', 'Seconds to watch after going live', 1800],
];

export function ProjectForm({ project, driver, submitLabel, onSubmit, pending, error, children }) {
  const [form, setForm] = useState(() => ({
    name: project.name,
    repo: { ...project.repo },
    containerPort: project.containerPort,
    appPath: project.appPath ?? '.',
    autoRecover: project.autoRecover ?? true,
    autoDeploy: project.autoDeploy ?? true,
    health: { ...project.health },
  }));
  const bind = (group, key) => ({
    value: group ? form[group][key] : form[key],
    onChange: ({ target }) => setForm((f) => (
      group ? { ...f, [group]: { ...f[group], [key]: target.value } } : { ...f, [key]: target.value }
    )),
  });
  const submit = (event) => {
    event.preventDefault();
    const health = Object.fromEntries(Object.entries(form.health).map(([k, v]) => [k, k === 'path' ? v : Number(v)]));
    onSubmit({ ...form, containerPort: Number(form.containerPort), health });
  };

  return (
    <form onSubmit={submit} className="form">
      <Field label="Project name" required maxLength={60} {...bind(null, 'name')} />
      <div className="columns">
        <Field label="GitHub repository" required placeholder="owner/repository" {...bind('repo', 'fullName')} />
        <Field label="Branch to deploy" required {...bind('repo', 'branch')} />
      </div>
      <div className="columns">
        <Field label="Container port" type="number" required min={1} max={65535} {...bind(null, 'containerPort')} />
        <Field label="Health check path" required hint="Must return 200 when the app is ready" {...bind('health', 'path')} />
      </div>
      {driver === 'docker' && (
        <Field label="App folder" required maxLength={200} hint="The folder in the repository that has the Dockerfile. A dot means the top folder." {...bind(null, 'appPath')} />
      )}
      <details>
        <summary>Health check and rollback rules</summary>
        <div className="columns">
          {HEALTH_NUMBERS.map(([key, label, max]) => (
            <Field key={key} label={label} type="number" required min={1} max={max} {...bind('health', key)} />
          ))}
        </div>
      </details>
      {driver === 'aws' && (
        <label className="check">
          <input type="checkbox" checked={form.autoDeploy} onChange={({ target }) => setForm((f) => ({ ...f, autoDeploy: target.checked }))} />
          <span>Release every push automatically<small>DeployHub looks for new images in Amazon ECR every 30 seconds. No webhook is needed.</small></span>
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={form.autoRecover} onChange={({ target }) => setForm((f) => ({ ...f, autoRecover: target.checked }))} />
        <span>Repair the live version automatically<small>If it stops working after its release, DeployHub starts it again or goes back to an earlier version.</small></span>
      </label>
      <ErrorNote error={error} />
      <div className="actions">
        <button className="primary" disabled={pending}>{pending ? 'Saving…' : submitLabel}</button>
        {children}
      </div>
    </form>
  );
}
