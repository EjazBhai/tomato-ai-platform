import { getDb } from './db.js';
import { AsyncTracePipeline } from './trace-pipeline.js';

/**
 * Dedicated Async Trace Worker Service
 * Periodically flushes / monitors the trace store independently of the gateway hot path.
 * Used by docker-compose.yml multi-service topology.
 */
const db = getDb();
const pipeline = new AsyncTracePipeline(db);
pipeline.start();

console.log('🧵 Tomato Async Trace Worker started (WAL batch consumer active)');

const heartbeat = setInterval(() => {
  const stats = pipeline.getStats();
  if (stats.queueDepth > 0 || stats.written > 0) {
    console.log(`[trace-worker] queue=${stats.queueDepth} written=${stats.written} dropped=${stats.dropped}`);
  }
}, 15_000);
if (heartbeat.unref) heartbeat.unref();

const shutdown = () => {
  clearInterval(heartbeat);
  pipeline.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
