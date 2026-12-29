import mongoose from 'mongoose';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { AwsDriver } from './deployment-engine/drivers/aws.js';
import { SimulatedDriver } from './deployment-engine/drivers/simulated.js';
import { DeploymentEngine } from './deployment-engine/engine.js';
import './models/index.js';

async function main() {
  const config = loadConfig();
  await mongoose.connect(config.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  // The engine relies on unique indexes, so they must exist before it starts.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));

  const engine = new DeploymentEngine({ driver: config.DEPLOY_DRIVER === 'aws' ? new AwsDriver() : new SimulatedDriver() });
  await engine.recover();

  const server = createApp({ config, engine }).listen(config.PORT, (err) => {
    if (err) throw err;
    console.log(`DeployHub API on http://localhost:${config.PORT} (driver: ${engine.driver.name})`);
  });

  const shutdown = async () => {
    console.log('Finishing running deployments before exit. Press Ctrl+C again to force.');
    process.once('SIGINT', () => process.exit(1));
    server.close();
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
