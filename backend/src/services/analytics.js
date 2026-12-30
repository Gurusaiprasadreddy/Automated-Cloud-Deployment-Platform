import { Deployment } from '../models/index.js';

/** Statistics over finished deployments of one driver, without automatic recoveries, so simulated, local and AWS results never mix. Averages are null when there is no data. */
export async function deploymentStats(projectIds, driver) {
  const [row] = await Deployment.aggregate([
    { $match: { project: { $in: projectIds }, driver, trigger: { $ne: 'recovery' }, status: { $in: ['succeeded', 'rolled_back', 'failed'] } } },
    {
      $group: {
        _id: null,
        finished: { $sum: 1 },
        succeeded: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } },
        rolledBack: { $sum: { $cond: [{ $eq: ['$status', 'rolled_back'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        // $avg skips the nulls, so each average covers only the matching deployments.
        avgDurationMs: { $avg: { $cond: [{ $eq: ['$status', 'succeeded'] }, '$durationMs', null] } },
        avgRollbackMs: { $avg: '$rollbackDurationMs' },
      },
    },
    { $project: { _id: 0 } },
  ]);
  const stats = row ?? { finished: 0, succeeded: 0, rolledBack: 0, failed: 0, avgDurationMs: null, avgRollbackMs: null };
  return { ...stats, driver, successRate: stats.finished ? stats.succeeded / stats.finished : null };
}
