import { Link } from 'react-router-dom';
import { api } from '../services/api.js';
import { clock, dateTime } from '../services/format.js';
import { useAction, useResource } from '../services/hooks.js';
import { LineChart } from './LineChart.jsx';
import { ErrorNote } from './ui.jsx';

const WATCH = {
  healthy: { label: 'Working', tone: 'good', icon: '✓' },
  unhealthy: { label: 'Not working', tone: 'critical', icon: '✕' },
  unknown: { label: 'Cannot check', tone: 'warning', icon: '?' },
};
const LEVEL = { good: { tone: 'good', icon: '✓' }, warning: { tone: 'warning', icon: '↺' }, critical: { tone: 'critical', icon: '✕' } };

export function WatchBadge({ watch }) {
  if (!watch) return null;
  const { label, tone, icon } = WATCH[watch.status];
  return <span className={`badge ${tone}`}><span aria-hidden="true">{icon}</span>{label}</span>;
}

function LiveHealth({ projectId, project, watch, canBreak, reload }) {
  const stop = useAction(async () => {
    if (!confirm('Stop the live version? Visitors will see errors until DeployHub has replaced it.')) return;
    await api.post(`/projects/${projectId}/break`);
    reload();
  });
  return (
    <div className="panel">
      <h2>Live version</h2>
      <div className="watch">
        {watch ? <WatchBadge watch={watch} /> : <span className="muted">Waiting for the first check</span>}
        {watch && <span>{watch.detail}</span>}
        {watch && <span className="muted">since {dateTime(watch.since)}, last checked {clock(watch.checkedAt)}</span>}
      </div>
      {watch?.needsAttention && <p className="error-note">Automatic recovery has no version left to try. Deploy a working version.</p>}
      <p className="muted">
        {project.autoRecover === false
          ? 'Automatic recovery is off. DeployHub only reports problems.'
          : 'If this version stops working, DeployHub starts it again. If that does not help, it goes back to an earlier version.'}
      </p>
      {canBreak && <button className="danger" onClick={stop.run} disabled={stop.pending}>Stop the live version to test recovery</button>}
      <ErrorNote error={stop.error} />
    </div>
  );
}

function AppLog({ projectId }) {
  const { data, error, reload } = useResource(`/projects/${projectId}/logs`);
  return (
    <section className="panel">
      <div className="panel-head"><h2>App output</h2><button className="small" onClick={reload}>Refresh</button></div>
      <ErrorNote error={error} />
      {data && (
        <div className="log short" tabIndex={0} aria-label="App output" ref={(el) => { if (el) el.scrollTop = el.scrollHeight; }}>
          {data.lines.length === 0 && <p>The app has written nothing yet.</p>}
          {data.lines.map((l, i) => <div key={l.at + i}><time>{clock(l.at)}</time><span>{l.message}</span></div>)}
        </div>
      )}
    </section>
  );
}

export function Monitoring({ projectId, project, driver, canBreak }) {
  const { data, error, reload } = useResource(`/projects/${projectId}/monitoring`, () => (driver === 'aws' ? 60_000 : 5000));
  if (!data) return error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>;
  const now = Date.now();
  return (
    <>
      <ErrorNote error={error} />
      {!data.live ? <div className="panel empty"><h2>Nothing is live yet</h2><p>Monitoring starts after the first successful release.</p></div> : (
        <>
          <LiveHealth projectId={projectId} project={project} watch={data.watch} canBreak={canBreak} reload={reload} />
          {data.metricsError && <p className="warn-note">Could not load the charts: {data.metricsError}</p>}
          {data.metrics.length > 0 && (
            <section className="panel"><h2>Last hour</h2>
              <div className="charts">{data.metrics.map((m) => <LineChart key={m.id} {...m} now={now} />)}</div>
            </section>
          )}
        </>
      )}
      <section className="panel"><h2>Alerts</h2>
        {data.alerts.length === 0 && <p className="muted">No problems so far.</p>}
        <ul className="alerts">
          {data.alerts.map((a) => (
            <li key={a._id}>
              <span className={`badge ${LEVEL[a.level].tone}`} aria-hidden="true">{LEVEL[a.level].icon}</span>
              <div>
                <b>{a.deployment ? <Link to={`/deployments/${a.deployment}`}>{a.title}</Link> : a.title}</b>
                <p>{a.detail}</p>
                <small className="muted">{dateTime(a.at)}{{ sent: ', sent to the alert address', failed: ', could not be sent' }[a.delivery]}</small>
              </div>
            </li>
          ))}
        </ul>
      </section>
      {data.live && data.hasLogs && <AppLog projectId={projectId} />}
    </>
  );
}
