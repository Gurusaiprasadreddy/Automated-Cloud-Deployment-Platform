import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { webhookRoutes } from './github-integration/webhook.js';
import { requireAuth } from './middleware/auth.js';
import { errorHandler, HttpError } from './middleware/errors.js';
import { authRoutes } from './routes/auth.js';
import { deploymentRoutes } from './routes/deployments.js';
import { projectRoutes } from './routes/projects.js';

export function createApp({ config, engine, authLimit = 20 }) {
  const deps = { config, engine, authLimit };
  const app = express();
  app.use(helmet());

  app.get('/api/health', (req, res) => {
    const ok = mongoose.connection.readyState === 1;
    res.status(ok ? 200 : 503).json({ ok });
  });
  app.use('/api/webhooks', webhookRoutes(deps));

  app.use(express.json({ limit: '100kb' }), cookieParser());
  app.use('/api/auth', authRoutes(deps));
  app.use('/api/projects', requireAuth(config), projectRoutes(deps));
  app.use('/api/deployments', requireAuth(config), deploymentRoutes(deps));

  app.use(() => { throw new HttpError(404, 'Not found'); });
  app.use(errorHandler);
  return app;
}
