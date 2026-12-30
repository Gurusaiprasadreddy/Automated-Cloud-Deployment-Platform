import { Link } from 'react-router-dom';
import { ErrorNote, StatTiles, StatusBadge } from '../components/ui.jsx';
import { WatchBadge } from '../components/Monitoring.jsx';
import { dateTime } from '../services/format.js';
import { useResource, useTitle } from '../services/hooks.js';

export function Projects() {
  useTitle('Projects');
  const { data, error } = useResource('/projects', () => 5000);
  return (
    <>
      <header className="page-head">
        <h1>Projects</h1>
        <Link className="button primary" to="/projects/new">New project</Link>
      </header>
      <ErrorNote error={error} />
      {!data && !error && <p className="muted">Loading…</p>}
      {data?.stats.finished > 0 && <StatTiles stats={data.stats} />}
      {data?.projects.length === 0 && (
        <div className="panel empty">
          <h2>No projects yet</h2>
          <p>Connect a GitHub repository to make your first release.</p>
        </div>
      )}
      {data?.projects.length > 0 && (
        <div className="table-wrap panel">
          <table>
            <thead><tr><th>Project</th><th>Branch</th><th>Live version</th><th>Latest deployment</th><th>When</th></tr></thead>
            <tbody>
              {data.projects.map((p) => (
                <tr key={p._id}>
                  <td><Link to={`/projects/${p._id}`}><b>{p.name}</b></Link><small className="muted">{p.repo.fullName}</small></td>
                  <td>{p.repo.branch}</td>
                  <td>{p.live ? <span className="slot-name"><i className={`dot ${p.live.slot}`} />{p.live.version ? `v${p.live.version}` : 'Earlier release'} on {p.live.slot}</span> : 'None'}{p.live && p.watch?.status !== 'healthy' && <WatchBadge watch={p.watch} />}</td>
                  <td>{p.latest ? <StatusBadge status={p.latest.status} /> : 'None'}</td>
                  <td>{dateTime(p.latest?.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
