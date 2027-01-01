import { readFileSync } from 'node:fs';
import { FAULT } from './fault.js';

const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const FAULTS = ['none', 'unhealthy', 'crash'];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

function integer(env, key, fallback, min, max) {
  const value = Number(env[key] || fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}, got "${env[key]}"`);
  }
  return value;
}

/** Reads settings from the environment. Throws on a bad value, so a misconfigured release never starts. */
export function loadConfig(env = process.env, fault = FAULT) {
  if (!FAULTS.includes(fault)) throw new Error(`FAULT must be one of: ${FAULTS.join(', ')}`);
  const logLevel = env.LOG_LEVEL || 'info';
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}`);
  return {
    name,
    version,
    commit: env.GIT_SHA || 'local', // set when the image is built
    port: integer(env, 'PORT', 3000, 0, 65535),
    logLevel,
    fault: env.ECS_CONTAINER_METADATA_URI_V4 ? fault : 'none', // ECS sets this variable in every task
    shutdownTimeoutMs: integer(env, 'SHUTDOWN_TIMEOUT_MS', 10_000, 0, 120_000),
  };
}
