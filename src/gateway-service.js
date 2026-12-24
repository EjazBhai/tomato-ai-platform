import { config } from './config.js';
import { createApp } from './server.js';

/**
 * Dedicated Data Plane Gateway Service (port 3000)
 * Used by docker-compose.yml multi-service topology.
 */
const app = createApp();
app.server.listen(config.port, () => {
  console.log(`⚡ Tomato Data Plane Gateway listening on http://0.0.0.0:${config.port}`);
  console.log(`   • OpenAI Endpoint : POST /v1/chat/completions`);
  console.log(`   • Health Check    : GET  /health`);
  console.log(`   • Eval Hooks      : ${config.enableEvalHooks ? 'ENABLED' : 'DISABLED'}`);
});

const shutdown = async () => {
  await app.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
