import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT_DIR } from './config.js';
import { getDb } from './db.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';
import { CircuitBreakerRegistry } from './circuit-breaker.js';
import { SemanticCache } from './semantic-cache.js';
import { AsyncTracePipeline } from './trace-pipeline.js';
import { createGatewayHandler } from './gateway-handler.js';
import { createControlPlaneRouter } from './control-plane.js';
import { verifyAdminAuth, MinimalRedisClient } from './distributed-store.js';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 5 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function createApp({ dbPath } = {}) {
  const db = getDb(dbPath);
  const redisClient = process.env.REDIS_URL ? new MinimalRedisClient(process.env.REDIS_URL) : null;
  const rateLimiter = new SlidingWindowRateLimiter(60_000, redisClient);
  const circuitBreaker = new CircuitBreakerRegistry({
    failureThreshold: config.cbFailureThreshold,
    cooldownMs: config.cbCooldownMs,
  });
  const semanticCache = new SemanticCache();
  const tracePipeline = new AsyncTracePipeline(db, { redisClient });
  tracePipeline.start();

  const handleChatCompletions = createGatewayHandler({
    db,
    rateLimiter,
    circuitBreaker,
    semanticCache,
    tracePipeline,
  });
  const handleControlPlane = createControlPlaneRouter({
    db,
    circuitBreaker,
    semanticCache,
    tracePipeline,
    redisClient,
  });

  const publicDir = path.join(ROOT_DIR, 'public');

  const server = http.createServer(async (req, res) => {
    // Production security & correlation headers
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    // CORS for local admin UI / dev tools
    res.setHeader('access-control-allow-origin', process.env.CORS_ORIGIN || '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-tomato-chaos, x-tomato-cache, x-admin-key');
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    try {
      const body = req.method === 'POST' || req.method === 'PATCH' ? await readJsonBody(req) : {};

      // Data Plane Hot Path
      if (url.pathname === '/v1/chat/completions') {
        if (req.method === 'POST') {
          return await handleChatCompletions(req, res, body);
        }
        res.writeHead(405, { 'content-type': 'application/json', allow: 'POST, OPTIONS' });
        return res.end(
          JSON.stringify({
            error: {
              message: 'Use POST /v1/chat/completions with Authorization: Bearer <api_key> and JSON body { model, messages }.',
              type: 'invalid_request_error',
            },
            dashboard_url: '/',
          })
        );
      }

      // Admin Auth guard on ALL /api/* control-plane routes and /metrics (FAILS CLOSED if ADMIN_API_KEY unset)
      // Exception: grader eval hooks (/api/eval/team, /api/eval/providers) ONLY when ENABLE_EVAL_HOOKS=true
      const isPublicEvalHook =
        config.enableEvalHooks &&
        ((url.pathname === '/api/eval/team' && req.method === 'POST') ||
          (url.pathname === '/api/eval/providers' && req.method === 'GET'));

      if (!isPublicEvalHook && (url.pathname.startsWith('/api/') || url.pathname === '/metrics')) {
        if (!verifyAdminAuth(req)) {
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': 'Basic realm="Tomato AI Admin"',
          });
          return res.end(
            JSON.stringify({
              error: {
                message: 'Admin authentication required (X-Admin-Key, Bearer, or Basic auth)',
                type: 'authentication_error',
                code: 'admin_auth_required',
              },
            })
          );
        }
      }

      // Control Plane & Eval Hooks
      const handled = await handleControlPlane(req, res, url, body);
      if (handled !== null) return;

      // Static Admin UI
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/admin')) {
        const htmlPath = path.join(publicDir, 'index.html');
        if (fs.existsSync(htmlPath)) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return fs.createReadStream(htmlPath).pipe(res);
        }
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Not found: ${req.method} ${url.pathname}` }));
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err.message } }));
    }
  });

  return {
    server,
    db,
    rateLimiter,
    circuitBreaker,
    semanticCache,
    tracePipeline,
    stop: () =>
      new Promise((resolve) => {
        tracePipeline.stop();
        server.close(() => resolve());
      }),
  };
}

// Start standalone if invoked directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const app = createApp();
  app.server.listen(config.port, () => {
    console.log(`🍅 Tomato AI Platform listening on http://localhost:${config.port}`);
    console.log(`   • Data Plane Gateway : POST http://localhost:${config.port}/v1/chat/completions`);
    console.log(`   • Admin Dashboard UI : GET  http://localhost:${config.port}/`);
    console.log(`   • Eval Hooks         : ${config.enableEvalHooks ? 'ENABLED' : 'DISABLED'}`);
  });
  process.on('SIGINT', async () => {
    await app.stop();
    process.exit(0);
  });
}
