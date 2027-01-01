import mongoose from 'mongoose';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { AwsDriver } from './deployment-engine/drivers/aws.js';
import { DockerDriver } from './deployment-engine/drivers/docker.js';
import { SimulatedDriver } from './deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from './deployment-engine/engine.js';
import { ImageWatcher } from './deployment-engine/image-watcher.js';
import { LiveWatcher } from './deployment-engine/watcher.js';
import './models/index.js';
import { Alerts } from './services/alerts.js';

const createDriver = (config) => ({
  simulated: () => new SimulatedDriver(),
  docker: () => new DockerDriver({ buildHosts: config.DOCKER_BUILD_HOSTS }),
  aws: () => new AwsDriver(),
})[config.DEPLOY_DRIVER]();

async function main() {
  const config = loadConfig();
  await mongoose.connect(config.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  // The engine relies on unique indexes, so they must exist before it starts.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));

  const engine = new DeploymentEngine({ driver: createDriver(config) });
  const watcher = new LiveWatcher({ engine, alerts: new Alerts({ engine }) });
  await engine.recover();
  watcher.start();
  const imageWatcher = new ImageWatcher({ engine });
  imageWatcher.start();

  const server = createApp({ config, engine, watcher, imageWatcher }).listen(config.PORT, (err) => {
    if (err) throw err;
    console.log(`DeployHub API on http://localhost:${config.PORT} (driver: ${engine.driver.name})`);
  });

  const shutdown = async () => {
    console.log('Finishing running deployments before exit. Press Ctrl+C again to force.');
    process.once('SIGINT', () => process.exit(1));
    server.close();
    watcher.stop();
    imageWatcher.stop();
    await engine.stop();
    server.closeAllConnections();
    await mongoose.disconnect();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
