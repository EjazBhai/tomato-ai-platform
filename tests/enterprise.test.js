process.env.FORCE_SIMULATED_PROVIDERS = 'true';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRedisUrl, encodeRespCommand, MinimalRedisClient, verifyAdminAuth } from '../src/distributed-store.js';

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
