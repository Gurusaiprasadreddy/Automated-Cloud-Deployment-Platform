import { randomUUID } from 'node:crypto';
import express from 'express';

/** `state.ready` is false while the process shuts down. `onVisitor` is called for every request except health checks. */
export function createApp({ config, logger, state, onVisitor = () => {} }) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const started = performance.now();
    const requestId = randomUUID();
    const path = req.path;
    if (path !== '/health') onVisitor();
    res.set('X-Request-Id', requestId);
    res.on('finish', () => {
      // Health checks run every few seconds, so they are only logged when they fail or at debug level.
      const level = res.statusCode >= 500 ? 'error' : path === '/health' ? 'debug' : 'info';
      logger[level]({
        requestId, method: req.method, path, status: res.statusCode, durationMs: Math.round(performance.now() - started),
      }, 'request');
    });
    next();
  });

  app.get('/', (req, res) => res.json({ message: 'Deployed by DeployHub', version: config.version }));

  app.get('/health', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (config.fault === 'unhealthy') return res.status(503).json({ status: 'broken on purpose' });
    if (!state.ready) return res.status(503).json({ status: 'shutting down' });
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });

  app.get('/api/version', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ name: config.name, version: config.version, commit: config.commit });
  });

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars -- Express identifies error handlers by their four arguments
  app.use((err, req, res, next) => {
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logger.error({ err }, 'unhandled error');
    if (res.headersSent) return res.destroy();
    res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
  });

  return app;
}
