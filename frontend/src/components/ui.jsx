import { useState } from 'react';
import { duration, percent, STATUS } from '../services/format.js';

export function StatusBadge({ status }) {
  const { label, tone, icon } = STATUS[status];
  return <span className={`badge ${tone}`}><span aria-hidden="true">{icon}</span>{label}</span>;
}

export function ErrorNote({ error }) {
  if (!error) return null;
  return (
    <div className="error-note" role="alert">
      {error.message}
      {error.details?.length > 0 && (
        <ul>{error.details.map((d) => <li key={d.field + d.message}><b>{d.field}</b>: {d.message}</li>)}</ul>
      )}
    </div>
  );
}

export function Field({ label, hint, ...input }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input {...input} />
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function CopyField({ label, value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked: the text can still be selected by hand */ }
  };
  return (
    <div className="copy-field">
      <span>{label}</span>
      <code>{value}</code>
      <button type="button" className="small" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

const NOT_AWS = {
  simulated: 'These releases ran on the simulator. Their timings are not measurements.',
  docker: 'These releases ran in Docker on the DeployHub computer. Their timings are real, but they are not AWS measurements.',
};

export function StatTiles({ stats }) {
  const tiles = [
    ['Success rate', percent(stats.successRate), `${stats.succeeded} of ${stats.finished} releases`],
    ['Rolled back', stats.rolledBack, `${stats.failed} failed with no rollback`],
    ['Average release time', duration(stats.avgDurationMs), 'successful releases'],
    ['Average rollback time', duration(stats.avgRollbackMs), 'from detection to recovery'],
  ];
  return (
    <section aria-label="Release statistics">
      <dl className="tiles">
        {tiles.map(([label, value, note]) => (
          <div key={label}><dt>{label}</dt><dd>{value}<small>{note}</small></dd></div>
        ))}
      </dl>
      {NOT_AWS[stats.driver] && <p className="muted note">{NOT_AWS[stats.driver]}</p>}
    </section>
  );
}
