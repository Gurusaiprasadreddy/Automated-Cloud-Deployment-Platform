export function duration(ms) {
  if (ms == null) return '–';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export const percent = (ratio) => (ratio == null ? '–' : `${Math.round(ratio * 100)}%`);

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const dateTime = (value) => (value ? dateFormat.format(new Date(value)) : '–');
export const clock = (value) => new Date(value).toLocaleTimeString(undefined, { hour12: false });

export const STATUS = {
  queued: { label: 'Queued', tone: 'idle', icon: '○' },
  building: { label: 'Building', tone: 'busy', icon: '◐' },
  deploying: { label: 'Deploying', tone: 'busy', icon: '◐' },
  validating: { label: 'Validating', tone: 'busy', icon: '◐' },
  switching: { label: 'Switching traffic', tone: 'busy', icon: '◐' },
  baking: { label: 'Watching', tone: 'busy', icon: '◐' },
  rolling_back: { label: 'Rolling back', tone: 'warning', icon: '↺' },
  succeeded: { label: 'Succeeded', tone: 'good', icon: '✓' },
  rolled_back: { label: 'Rolled back', tone: 'warning', icon: '↺' },
  failed: { label: 'Failed', tone: 'critical', icon: '✕' },
};
export const isFinished = (status) => ['succeeded', 'rolled_back', 'failed'].includes(status);

export function triggerText(d) {
  if (d.trigger === 'push') return d.commit?.message || 'Push';
  if (d.trigger === 'redeploy') return `Redeploy of version ${d.sourceVersion}`;
  if (d.trigger === 'recovery') return `Automatic recovery with ${d.sourceVersion ? `version ${d.sourceVersion}` : 'the earlier release'}`;
  return 'Manual deployment';
}
