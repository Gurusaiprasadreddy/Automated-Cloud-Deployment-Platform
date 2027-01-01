import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Monitoring, WatchBadge } from '../components/Monitoring.jsx';
import { ProjectForm } from '../components/ProjectForm.jsx';
import { ErrorNote, StatTiles, StatusBadge } from '../components/ui.jsx';
import { WebhookSetup } from '../components/WebhookSetup.jsx';
import { api } from '../services/api.js';
import { dateTime, duration, isFinished, triggerText } from '../services/format.js';
import { useAction, useResource, useTitle } from '../services/hooks.js';

const SCENARIOS = [
  ['healthy', 'Healthy release'],
  ['build_failure', 'The build fails'],
  ['unhealthy', 'New version fails its health checks'],
  ['crash_after_switch', 'New version crashes after going live'],
];

function Slots({ live, current, watch }) {
  return (
    <section className="slots" aria-label="Blue and green slots">
      {['blue', 'green'].map((slot) => {
        const isLive = live?.slot === slot;
        const candidate = current?.slot === slot ? current : null;
        // While a new release is being watched it already has the traffic, though it is not promoted yet.
        const candidateHasTraffic = current?.status === 'baking';
        const hasTraffic = candidateHasTraffic ? Boolean(candidate) : isLive;
        return (
          <div key={slot} className={`slot ${slot} ${hasTraffic ? 'live' : ''}`}>
            <h3><i className={`dot ${slot}`} />{slot === 'blue' ? 'Blue' : 'Green'}</h3>
            {candidate && !isLive ? (
              <><strong>v{candidate.version}</strong><StatusBadge status={candidate.status} />{hasTraffic && <span>Receiving all traffic</span>}</>
            ) : isLive ? (
              <><strong>{live.version ? `v${live.version}` : 'Earlier release'}</strong><span>{candidateHasTraffic ? 'On standby for rollback' : 'Receiving all traffic'}</span>{!current && <WatchBadge watch={watch} />}</>
            ) : (
              <><strong className="muted">Empty</strong><span className="muted">The next release starts here{live?.slot || slot === 'blue' ? '' : ' after blue'}</span></>
            )}
          </div>
        );
      })}
    </section>
  );
}

function ImageWatch({ project, images }) {
  if (!project.autoDeploy) return <p className="muted">New images are not released automatically. Turn this on under Settings.</p>;
  if (!images) return null;
  return images.error
    ? <p className="warn-note">Could not look for new images in Amazon ECR, trying again: {images.error}</p>
    : <p className="muted">A push to {project.repo.branch} is released automatically. Last looked for a new image: {dateTime(images.checkedAt)}</p>;
}

function DeployControls({ projectId, driver, scenarios, ready, onDeployed }) {
  const [scenario, setScenario] = useState('healthy');
  const { run, pending, error } = useAction(async () => {
    await api.post(`/projects/${projectId}/deployments`, scenarios ? { scenario } : {});
    onDeployed();
  });
  return (
    <div className="deploy">
      {scenarios && (
        <label className="field inline"><span>Scenario</span>
          <select value={scenario} onChange={(e) => setScenario(e.target.value)}>
            {SCENARIOS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      )}
      <button className="primary" onClick={run} disabled={pending || !ready}>{driver === 'aws' ? 'Deploy newest image' : 'Deploy'}</button>
      <ErrorNote error={error} />
    </div>
  );
}

function History({ deployments, liveId, onRedeploy }) {
  const redeploy = useAction(async (id) => { await api.post(`/deployments/${id}/redeploy`); onRedeploy(); });
  if (!deployments.length) return <p className="muted">Nothing deployed yet. Press Deploy, or push to the connected branch.</p>;
  return (
    <>
      <ErrorNote error={redeploy.error} />
      <div className="table-wrap">
        <table>
          <thead><tr><th>Version</th><th>Status</th><th>Cause</th><th>Started</th><th>Duration</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {deployments.map((d) => (
              <tr key={d._id}>
                <td><Link to={`/deployments/${d._id}`}><b>v{d.version}</b></Link></td>
                <td><StatusBadge status={d.status} /></td>
                <td>{triggerText(d)}<small className="muted">{d.failure?.reason ?? d.commit?.sha?.slice(0, 7)}</small></td>
                <td>{dateTime(d.createdAt)}</td>
                <td>{duration(d.durationMs)}</td>
                <td>{d.status === 'succeeded' && d._id !== liveId && (
                  <button className="small" disabled={redeploy.pending} onClick={() => redeploy.run(d._id)}>Deploy again</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AwsTarget({ project, onSaved }) {
  const [text, setText] = useState('');
  const { run, pending, error } = useAction(async () => {
    let target;
    try {
      target = JSON.parse(text);
    } catch {
      throw new Error('This is not valid JSON. Copy the whole output, including the braces.');
    }
    await api.put(`/projects/${project._id}/aws`, target);
    setText('');
    onSaved();
  });
  return (
    <div className="panel"><h2>AWS target</h2>
      {project.aws
        ? <p>Releases go to <b>{project.aws.services.blue}</b> and <b>{project.aws.services.green}</b> in cluster <b>{project.aws.cluster}</b>.</p>
        : <p>Tell DeployHub where to release.</p>}
      <form className="form" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <label className="field"><span>Terraform output</span>
          <textarea rows={6} required spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
          <small>In the environment's Terraform folder, run <code>terraform output -json sample_app</code> and paste the result.</small>
        </label>
        <ErrorNote error={error} />
        <div className="actions"><button disabled={pending}>{project.aws ? 'Replace target' : 'Save target'}</button></div>
      </form>
    </div>
  );
}

function Settings({ data, reload }) {
  const { project } = data;
  const navigate = useNavigate();
  const [webhook, setWebhook] = useState(data.webhook);
  const [saved, setSaved] = useState(false);
  const save = useAction(async (body) => {
    setSaved(false);
    await api.put(`/projects/${project._id}`, body);
    setSaved(true);
    reload();
  });
  const rotate = useAction(async () => {
    if (!confirm('Generate a new secret? GitHub pushes will be refused until you update the webhook.')) return;
    setWebhook((await api.post(`/projects/${project._id}/webhook-secret`)).webhook);
  });
  const remove = useAction(async () => {
    if (!confirm(`Delete ${project.name} and its deployment history? This cannot be undone.`)) return;
    await api.delete(`/projects/${project._id}`);
    navigate('/');
  });
  return (
    <>
      {data.driver === 'aws' && <AwsTarget project={project} onSaved={reload} />}
      <div className="panel"><h2>GitHub webhook{data.driver === 'aws' && ' (optional)'}</h2>
        {data.driver === 'aws' && <p>Pushes are released without it. With it, a release also appears while GitHub is still building, and failed builds are shown.</p>}
        <WebhookSetup project={project} webhook={webhook} />
        <ErrorNote error={rotate.error} />
        <button onClick={rotate.run} disabled={rotate.pending}>Generate new secret</button>
      </div>
      <div className="panel"><h2>Configuration</h2>
        <ProjectForm driver={data.driver} project={project} submitLabel="Save changes" onSubmit={save.run} pending={save.pending} error={save.error}>
          {saved && <span role="status">Saved. Applies from the next deployment.</span>}
        </ProjectForm>
      </div>
      <div className="panel"><h2>Delete project</h2>
        <p>Removes the project, its deployment history and its logs.</p>
        <ErrorNote error={remove.error} />
        <button className="danger" onClick={remove.run} disabled={remove.pending}>Delete project</button>
      </div>
    </>
  );
}

export function Project() {
  const { id } = useParams();
  const [tab, setTab] = useState('releases');
  const [limit, setLimit] = useState(20);
  const history = useResource(`/projects/${id}/deployments?limit=${limit}`,
    (d) => (d.deployments.some((x) => !isFinished(x.status)) ? 1000 : 5000));
  const deployments = history.data?.deployments ?? [];
  const current = deployments.find((d) => d.active);
  const details = useResource(`/projects/${id}`, () => (current ? 1000 : 5000));
  const { data, error } = details;
  useTitle(data?.project.name);
  const refresh = () => { history.reload(); details.reload(); };

  if (!data) return error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>;
  const { project, stats, driver, scenarios, url, watch, images } = data;
  const needsTarget = driver === 'aws' && !project.aws;
  return (
    <>
      <nav className="crumbs"><Link to="/">Projects</Link></nav>
      <header className="page-head">
        <div><h1>{project.name}</h1><p className="muted">{project.repo.fullName}, branch {project.repo.branch}</p>
          {url && <p><a href={url} target="_blank" rel="noreferrer">Open the live app</a></p>}</div>
        <DeployControls projectId={id} driver={driver} scenarios={scenarios} ready={!needsTarget} onDeployed={refresh} />
      </header>
      <ErrorNote error={error ?? history.error} />
      {needsTarget && <p className="warn-note">This project has no AWS target yet. Add it under Settings to start deploying.</p>}
      <div className="tabs" role="group" aria-label="Project sections">
        {[['releases', 'Releases'], ['monitoring', 'Monitoring'], ['settings', 'Settings']].map(([key, label]) => (
          <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {tab === 'monitoring' && <Monitoring projectId={id} project={project} driver={driver} canBreak={scenarios && !current && Boolean(project.live)} />}
      {tab === 'settings' && <Settings data={data} reload={refresh} />}
      {tab === 'releases' && (
        <>
          <Slots live={project.live} current={current} watch={watch} />
          {driver === 'aws' && project.aws && <ImageWatch project={project} images={images} />}
          {stats.finished > 0 && <StatTiles stats={stats} />}
          <section className="panel"><h2>Deployment history</h2>
            {history.data ? <History deployments={deployments} liveId={project.live?.deployment} onRedeploy={refresh} /> : <p className="muted">Loading…</p>}
            {history.data?.hasMore && limit < 100 && <button onClick={() => setLimit(100)}>Show more</button>}
          </section>
        </>
      )}
    </>
  );
}
