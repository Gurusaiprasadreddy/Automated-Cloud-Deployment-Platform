import mongoose from 'mongoose';

const { Schema } = mongoose;
const ref = (model) => ({ type: Schema.Types.ObjectId, ref: model });

export const User = mongoose.model('User', new Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true, lowercase: true },
  passwordHash: { type: String, required: true, select: false },
}, { timestamps: true }));

const projectSchema = new Schema({
  owner: { ...ref('User'), required: true },
  name: { type: String, required: true },
  repo: {
    fullName: { type: String, required: true }, // "owner/name"
    branch: { type: String, required: true },
  },
  containerPort: { type: Number, required: true },
  appPath: { type: String, default: '.' }, // folder with the Dockerfile; used by the docker driver
  health: {
    path: { type: String, required: true },
    intervalSeconds: { type: Number, required: true },
    healthyThreshold: { type: Number, required: true },   // consecutive passes before traffic moves
    unhealthyThreshold: { type: Number, required: true }, // consecutive failures that trigger rollback
    maxAttempts: { type: Number, required: true },
    bakeSeconds: { type: Number, required: true },        // watch period after the traffic switch
  },
  autoRecover: { type: Boolean, default: true }, // replace a live release that stops working
  autoDeploy: { type: Boolean, default: true }, // release new images without a webhook; AWS driver only
  seenImage: { sha: String, pushedAt: Date }, // newest image the image watcher has dealt with
  webhookSecret: { type: String, required: true, select: false }, // encrypted
  lastVersion: { type: Number, default: 0 },
  // Where the AWS driver releases to, taken from Terraform's sample_app output.
  aws: {
    cluster: String,
    services: { blue: String, green: String },
    targetGroupArns: { blue: String, green: String },
    listenerRuleArn: String,
    taskFamily: String,
    repositoryUrl: String,
    logGroup: String,
    alertsTopicArn: String,
    maxTasks: Number, // set when Terraform created automatic scaling
  },
  // The release currently receiving traffic. Only the engine writes this.
  live: {
    driver: String,
    slot: { type: String, enum: ['blue', 'green'] },
    deployment: ref('Deployment'),
    version: Number,
    imageUri: String,
    since: Date,
  },
}, { timestamps: true });
projectSchema.index({ owner: 1, name: 1 }, { unique: true });
// Two projects releasing to the same services would undo each other's work.
projectSchema.index({ 'aws.listenerRuleArn': 1 }, { unique: true, partialFilterExpression: { 'aws.listenerRuleArn': { $type: 'string' } } });
export const Project = mongoose.model('Project', projectSchema);

export const STATUSES = [
  'queued', 'building', 'deploying', 'validating', 'switching', 'baking',
  'succeeded', 'rolling_back', 'rolled_back', 'failed',
];
export const TERMINAL = ['succeeded', 'rolled_back', 'failed'];
export const SCENARIOS = ['healthy', 'build_failure', 'unhealthy', 'crash_after_switch'];

const deploymentSchema = new Schema({
  project: { ...ref('Project'), required: true },
  version: { type: Number, required: true },
  trigger: { type: String, enum: ['push', 'manual', 'redeploy', 'recovery'], required: true },
  triggeredBy: String,
  commit: { sha: String, message: String, author: String },
  sourceVersion: Number, // redeploy and recovery: the version whose image is reused
  driver: { type: String, required: true }, // keeps simulated results separable from AWS results
  scenario: { type: String, enum: SCENARIOS }, // drivers with supportsScenarios only
  deliveryId: String, // GitHub delivery, for idempotency
  status: { type: String, enum: STATUSES, default: 'queued' },
  active: { type: Boolean, default: false }, // true while the engine is working on it
  slot: { type: String, enum: ['blue', 'green'] },
  imageUri: String,
  trafficSwitched: { type: Boolean, default: false },
  failure: { stage: String, reason: String },
  stages: [{ _id: false, status: String, at: Date }],
  startedAt: Date,
  finishedAt: Date,
  durationMs: Number,
  rollbackDurationMs: Number,
  // Requests sent through the proxy during the release
  traffic: { requests: Number, failed: Number, longestOutageMs: Number, observedMs: Number },
}, { timestamps: true });
deploymentSchema.index({ project: 1, version: -1 }, { unique: true });
// The database itself guarantees at most one running deployment per project.
deploymentSchema.index({ project: 1 }, { name: 'one_active_per_project', unique: true, partialFilterExpression: { active: true } });
deploymentSchema.index({ project: 1, deliveryId: 1 }, { unique: true, partialFilterExpression: { deliveryId: { $type: 'string' } } });
export const Deployment = mongoose.model('Deployment', deploymentSchema);

// Results of GitHub Actions runs. They can arrive before the deployment that needs them.
const buildSchema = new Schema({
  project: { ...ref('Project'), required: true },
  sha: { type: String, required: true },
  conclusion: { type: String, required: true },
  url: String,
}, { timestamps: true });
buildSchema.index({ project: 1, sha: 1 }, { unique: true });
buildSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
export const Build = mongoose.model('Build', buildSchema);

const logSchema = new Schema({
  deployment: { ...ref('Deployment'), required: true },
  seq: { type: Number, required: true },
  at: { type: Date, required: true },
  level: { type: String, enum: ['info', 'warn', 'error'], required: true },
  stage: String,
  message: { type: String, required: true },
});
logSchema.index({ deployment: 1, seq: 1 }, { unique: true });
export const DeploymentLog = mongoose.model('DeploymentLog', logSchema);

const alertSchema = new Schema({
  project: { ...ref('Project'), required: true },
  deployment: ref('Deployment'),
  at: { type: Date, required: true },
  level: { type: String, enum: ['good', 'warning', 'critical'], required: true },
  title: { type: String, required: true },
  detail: String,
  delivery: { type: String, enum: ['sent', 'failed'] }, // only when the driver can send messages
});
alertSchema.index({ project: 1, at: -1 });
alertSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export const Alert = mongoose.model('Alert', alertSchema);

// Measurements of live releases, for drivers without a monitoring service of their own.
const sampleSchema = new Schema({
  project: { ...ref('Project'), required: true },
  at: { type: Date, required: true },
  latencyMs: Number,
  cpuPercent: Number,
  memoryMb: Number,
});
sampleSchema.index({ project: 1, at: 1 });
sampleSchema.index({ at: 1 }, { expireAfterSeconds: 24 * 3600 });
export const Sample = mongoose.model('Sample', sampleSchema);
