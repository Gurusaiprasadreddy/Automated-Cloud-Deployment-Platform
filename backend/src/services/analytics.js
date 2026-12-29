import { Deployment } from '../models/index.js';

/** Release statistics over finished deployments. Averages are null when there is no data. */
export async function deploymentStats(projectIds) {
  const [row] = await Deployment.aggregate([
    { $match: { project: { $in: projectIds }, status: { $in: ['succeeded', 'rolled_back', 'failed'] } } },
    {
      $group: {
        _id: null,
        finished: { $sum: 1 },
        succeeded: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } },
        rolledBack: { $sum: { $cond: [{ $eq: ['$status', 'rolled_back'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        simulated: { $sum: { $cond: [{ $eq: ['$driver', 'simulated'] }, 1, 0] } },
        // $avg skips the nulls, so each average covers only the matching deployments.
        avgDurationMs: { $avg: { $cond: [{ $eq: ['$status', 'succeeded'] }, '$durationMs', null] } },
        avgRollbackMs: { $avg: '$rollbackDurationMs' },
      },
    },
    { $project: { _id: 0 } },
  ]);
  const stats = row ?? { finished: 0, succeeded: 0, rolledBack: 0, failed: 0, simulated: 0, avgDurationMs: null, avgRollbackMs: null };
  return { ...stats, successRate: stats.finished ? stats.succeeded / stats.finished : null };
}
