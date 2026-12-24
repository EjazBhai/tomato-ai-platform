process.env.FORCE_SIMULATED_PROVIDERS = 'true';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRedisUrl, encodeRespCommand, MinimalRedisClient, verifyAdminAuth } from '../src/distributed-store.js';
import { createApp } from '../src/server.js';

test('Enterprise: GET /health/deep returns structured DB, memory, trace, and CB checks', async () => {
  const prev = process.env.ADMIN_API_KEY;
  process.env.ADMIN_API_KEY = 'deep-health-admin-key';
  const app = createApp({ dbPath: ':memory:' });
  await new Promise((r) => app.server.listen(0, r));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const h = await fetch(`${url}/health/deep`);
    assert.equal(h.status, 200);
    const body = await h.json();
    assert.equal(body.status, 'healthy');
    assert.equal(body.checks.database.status, 'pass');
    assert.equal(body.checks.memory.status, 'pass');
    assert.equal(body.checks.trace_pipeline.status, 'pass');

    const b = await fetch(`${url}/api/backup`, { method: 'POST', headers: { 'x-admin-key': 'deep-health-admin-key' } });
    assert.equal(b.status, 200);
    const bd = await b.json();
    assert.ok(bd.counts.teams >= 1);

    const fUnauth = await fetch(`${url}/api/failures`);
    assert.equal(fUnauth.status, 401);
    const f = await fetch(`${url}/api/failures`, { headers: { 'x-admin-key': 'deep-health-admin-key' } });
    assert.equal(f.status, 200);
    const fd = await f.json();
    assert.ok(typeof fd.total_incidents === 'number' && Array.isArray(fd.incidents));

    const sr = await fetch(`${url}/api/shadow-report`, { headers: { 'x-admin-key': 'deep-health-admin-key' } });
    assert.equal(sr.status, 200);
    const srd = await sr.json();
    assert.ok(srd.production && srd.shadow && srd.recommendation);
  } finally {
    await app.stop();
    if (prev === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = prev;
  }
});

test('Enterprise: parseRedisUrl handles auth, port, and db index', () => {
  const cfg = parseRedisUrl('redis://:secret@redis.internal:6380/2');
  assert.equal(cfg.host, 'redis.internal');
  assert.equal(cfg.port, 6380);
  assert.equal(cfg.password, 'secret');
  assert.equal(cfg.db, 2);
  assert.equal(parseRedisUrl(''), null);
});

test('Enterprise: encodeRespCommand produces valid RESP2 wire frames', () => {
  assert.equal(encodeRespCommand(['PING']), '*1\r\n$4\r\nPING\r\n');
  assert.equal(encodeRespCommand(['INCR', 'rl:k1']), '*2\r\n$4\r\nINCR\r\n$5\r\nrl:k1\r\n');
});

test('Enterprise: MinimalRedisClient reports disabled when REDIS_URL unset', async () => {
  const client = new MinimalRedisClient('');
  assert.equal(client.enabled, false);
  assert.equal(await client.ping(), false);
});

test('Enterprise: verifyAdminAuth FAILS CLOSED when ADMIN_API_KEY unset', () => {
  assert.equal(verifyAdminAuth({ headers: {} }, ''), false);
  assert.equal(verifyAdminAuth({ headers: { 'x-admin-key': 'anything' } }, ''), false);
});

test('Enterprise: verifyAdminAuth enforces constant-time X-Admin-Key and Basic auth', () => {
  assert.equal(verifyAdminAuth({ headers: {} }, 'super-secret'), false);
  assert.equal(verifyAdminAuth({ headers: { 'x-admin-key': 'wrong' } }, 'super-secret'), false);
  assert.equal(verifyAdminAuth({ headers: { 'x-admin-key': 'super-secret' } }, 'super-secret'), true);
  const basic = 'Basic ' + Buffer.from('admin:super-secret').toString('base64');
  assert.equal(verifyAdminAuth({ headers: { authorization: basic } }, 'super-secret'), true);
});
