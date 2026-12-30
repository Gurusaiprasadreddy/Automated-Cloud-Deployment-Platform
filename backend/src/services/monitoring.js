import { Alert, Sample } from '../models/index.js';

export const HOUR = 3_600_000;
const LOCAL_CHARTS = [
  ['latencyMs', 'Response time', 'ms'],
  ['cpuPercent', 'CPU', '%'],
  ['memoryMb', 'Memory', 'MB'],
];

/** The last hour as charts: from the driver's own source (CloudWatch), or from the watcher's samples. */
export async function charts(driver, project) {
  if (driver.metrics) return driver.metrics(project, { from: new Date(Date.now() - HOUR), to: new Date() });
  if (!driver.usage) return [];
  const samples = await Sample.find({ project: project._id, at: { $gte: new Date(Date.now() - HOUR) } }).sort({ at: 1 }).lean();
  return LOCAL_CHARTS.map(([id, label, unit]) => ({
    id, label, unit, points: samples.filter((s) => s[id] != null).map((s) => [s.at.getTime(), s[id]]),
  }));
}

export const recentAlerts = (project) => Alert.find({ project: project._id }).sort({ at: -1 }).limit(20).lean();
