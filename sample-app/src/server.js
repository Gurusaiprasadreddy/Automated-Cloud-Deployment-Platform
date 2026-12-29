import pino from 'pino';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  pino().fatal(err.message);
  process.exit(1);
}

const logger = pino({
  level: config.logLevel,
  base: { app: config.name, version: config.version, commit: config.commit },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
});
const state = { ready: true };

const server = createApp({ config, logger, state }).listen(config.port, (err) => {
  if (err) {
    logger.fatal({ err }, 'could not start');
    process.exit(1);
  }
  logger.info({ port: server.address().port }, 'listening');
});

// ECS sends SIGTERM before stopping a task. Finish open requests, then exit.
function shutdown(signal) {
  if (!state.ready) return;
  state.ready = false;
  logger.info({ signal }, 'shutting down');
  server.close(() => {
    logger.info('stopped');
    process.exit(0);
  });
  setTimeout(() => {
    logger.warn('open requests did not finish in time');
    process.exit(1);
  }, config.shutdownTimeoutMs).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
