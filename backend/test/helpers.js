import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { Deployment, DeploymentLog, Project } from '../src/models/index.js';

/** Each test file gets its own throwaway database, so files can run in parallel. */
export async function connect() {
  const base = process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
  await mongoose.connect(base, { dbName: `deployhub_test_${randomBytes(6).toString('hex')}`, serverSelectionTimeoutMS: 5000 });
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}

export async function disconnect() {
  if (!mongoose.connection.name?.startsWith('deployhub_test_')) throw new Error('Refusing to drop a non-test database');
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}

export const createProject = (overrides = {}) => Project.create({
  owner: new mongoose.Types.ObjectId(),
  name: `project-${randomBytes(4).toString('hex')}`,
  repo: { fullName: 'acme/shop', branch: 'main' },
  containerPort: 3000,
  health: { path: '/health', intervalSeconds: 1, healthyThreshold: 2, unhealthyThreshold: 2, maxAttempts: 4, bakeSeconds: 3 },
  webhookSecret: 'unused',
  ...overrides,
});

export const reload = (deployment) => Deployment.findById(deployment._id);
export const messages = async (deployment) =>
  (await DeploymentLog.find({ deployment: deployment._id }).sort({ seq: 1 })).map((l) => l.message);
