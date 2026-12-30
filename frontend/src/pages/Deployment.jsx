import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ErrorNote, StatusBadge } from '../components/ui.jsx';
import { clock, dateTime, duration, triggerText } from '../services/format.js';
import { useResource, useTitle } from '../services/hooks.js';

const PATH = ['building', 'deploying', 'validating', 'switching', 'baking', 'succeeded'];
const FAILED_AT = {
  building: 'The build failed',
  deploying: 'The new version could not start',
  validating: 'The new version did not pass validation',
  switching: 'Traffic could not be switched',
  baking: 'The new version failed after going live',
};

function Pipeline({ deployment: d }) {
  const reached = new Map(d.stages.map((s) => [s.status, s.at]));
  const failedAt = d.failure?.stage;
  const steps = PATH.filter((s) => s !== 'building' || !['redeploy', 'recovery'].includes(d.trigger)).map((status) => {
    const state = status === failedAt ? 'broken'
      : status === d.status && status !== 'succeeded' ? 'now'
      : reached.has(status) ? 'done' : 'todo';
    return { status, state, at: reached.get(status) };
  });
  const names = { switching: 'Switch traffic', baking: 'Watch', building: 'Build', deploying: 'Deploy', validating: 'Validate', succeeded: 'Live' };
  const words = { done: 'Done', now: 'In progress', broken: 'Failed', todo: failedAt ? 'Not reached' : 'Waiting' };
  return (
    <ol className="pipeline">
      {steps.map(({ status, state, at }) => (
        <li key={status} className={state}>
          <span className="mark" aria-hidden="true">{{ done: '✓', now: '◐', broken: '✕', todo: '' }[state]}</span>
          <b>{names[status]}</b><small>{words[state]}{at && `, ${clock(at)}`}</small>
        </li>
      ))}
    </ol>
  );
}

function useEvents(id, onStatus) {
  const [logs, setLogs] = useState([]);
  const handler = useRef(onStatus);
  handler.current = onStatus;
  useEffect(() => {
    setLogs([]);
    const source = new EventSource(`/api/deployments/${id}/events`);
    source.addEventListener('log', (e) => {
      const log = JSON.parse(e.data);
      setLogs((all) => (all.length && all.at(-1).seq >= log.seq ? all : [...all, log]));
    });
    source.addEventListener('status', () => handler.current());
    source.addEventListener('end', () => source.close());
    return () => source.close();
  }, [id]);
  return logs;
}

export function Deployment() {
  const { id } = useParams();
  const { data, error, reload } = useResource(`/deployments/${id}`);
  const logs = useEvents(id, reload);
  const box = useRef(null);
  const follow = useRef(true); // stop scrolling when the reader has scrolled up
  useEffect(() => { if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [logs]);
  useTitle(data && `${data.project.name} v${data.deployment.version}`);

  if (!data) return error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>;
  const { deployment: d, project } = data;
  const facts = [
    ['Cause', triggerText(d)],
    ['Started by', d.triggeredBy],
    ['Commit', d.commit?.sha?.slice(0, 12)],
    ['Image', d.imageUri],
    ['Slot', d.slot],
    ['Started', dateTime(d.startedAt)],
    ['Duration', d.durationMs != null && duration(d.durationMs)],
    ['Rollback took', d.rollbackDurationMs != null && duration(d.rollbackDurationMs)],
    ['Downtime test', d.traffic?.requests > 0 && (d.traffic.failed
      ? `${d.traffic.failed} of ${d.traffic.requests} requests failed, longest outage ${duration(d.traffic.longestOutageMs)}`
      : `No failures in ${d.traffic.requests} requests`)],
    ['Ran on', { simulated: 'Simulator, not AWS', docker: 'Docker on the DeployHub computer, not AWS', aws: 'AWS' }[d.driver]],
  ].filter(([, value]) => value);
  return (
    <>
      <nav className="crumbs"><Link to="/">Projects</Link> / <Link to={`/projects/${project._id}`}>{project.name}</Link></nav>
      <header className="page-head"><h1>Version {d.version}</h1><StatusBadge status={d.status} /></header>
      {d.failure?.reason && (
        <div className="error-note">
          <b>{FAILED_AT[d.failure.stage] ?? 'The deployment failed'}.</b> {d.failure.reason}.{' '}
          {d.status === 'rolled_back' && d.trigger !== 'recovery' && (d.trafficSwitched
            ? 'Traffic was returned to the previous version.'
            : 'Traffic stayed on the previous version throughout.')}
        </div>
      )}
      <Pipeline deployment={d} />
      <div className="split">
        <section className="panel">
          <h2>Log</h2>
          <div className="log" ref={box} tabIndex={0} aria-label="Deployment log"
            onScroll={({ currentTarget: el }) => { follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
            {logs.length === 0 && <p>Waiting for output…</p>}
            {logs.map((l) => (
              <div key={l.seq} className={l.level}><time>{clock(l.at)}</time><span>{l.level !== 'info' && <b>{l.level} </b>}{l.message}</span></div>
            ))}
          </div>
        </section>
        <section className="panel">
          <h2>Details</h2>
          <dl className="facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        </section>
      </div>
    </>
  );
}
