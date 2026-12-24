import { config } from './config.js';
import { createApp } from './server.js';

/**
 * Dedicated Control Plane & Admin UI Service (port 3001)
 * Used by docker-compose.yml multi-service topology.
 */
const app = createApp();
const port = config.controlPlanePort;

app.server.listen(port, () => {
  console.log(`🎛️  Tomato Control Plane & Admin UI listening on http://0.0.0.0:${port}`);
  console.log(`   • Admin Dashboard : GET  /`);
  console.log(`   • Eval Hooks      : ${config.enableEvalHooks ? 'ENABLED' : 'DISABLED'}`);
});

const shutdown = async () => {
  await app.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
