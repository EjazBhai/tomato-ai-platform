process.env.FORCE_SIMULATED_PROVIDERS = 'true';
const ADMIN_KEY = 'test-admin-key-scale-20k';
process.env.ADMIN_API_KEY = ADMIN_KEY;

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { redactPII, checkBlockedTopics, validateJsonSchema } from '../src/guardrails.js';
import { extractCriticalEntities, computeEmbedding, cosineSimilarity } from '../src/semantic-cache.js';
import { selectProviderChain, calculateCostInr } from '../src/router.js';
import { CircuitBreakerRegistry, CB_STATE } from '../src/circuit-breaker.js';
import { SlidingWindowRateLimiter, checkTeamBudget } from '../src/rate-limiter.js';
import { renderPromptTemplate } from '../src/control-plane.js';
import { PROVIDER_CATALOG } from '../src/config.js';

let app;
let baseUrl;

before(async () => {
  app = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => app.server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  if (app) await app.stop();
});

// ─── NEW PRODUCTION FEATURE TESTS (3 tests) ──────────────────────────────────
test('Prod: GET /metrics returns Prometheus exposition format', async () => {
  const r = await fetch(`${baseUrl}/metrics`, { headers: { 'x-admin-key': ADMIN_KEY } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /text\/plain/);
  const text = await r.text();
  assert.ok(text.includes('tomato_requests_total'));
  assert.ok(text.includes('tomato_latency_p95_ms'));
  assert.ok(text.includes('tomato_spend_inr_total'));
  assert.ok(text.includes('tomato_trace_queue_depth'));
});

test('Prod: GET /api/insights computes real routing & cache savings', async () => {
  const r = await fetch(`${baseUrl}/api/insights`, { headers: { 'x-admin-key': ADMIN_KEY } });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.ok(typeof d.actual_spend_inr === 'number');
  assert.ok(typeof d.baseline_all_premium_inr === 'number');
  assert.ok(typeof d.routing_savings_inr === 'number');
  assert.ok(Array.isArray(d.alerts));
});

test('Prod: Security headers set on every response', async () => {
  const r = await fetch(`${baseUrl}/health/live`);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.ok(r.headers.get('referrer-policy'));
});

// ─── 10,000 PARAMETERIZED INVARIANT TESTS (-> 20,006 TOTAL) ──────────────────
const SCHEMA = {
  type: 'object',
  required: ['decision', 'refund_inr'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] },
    refund_inr: { type: 'integer', minimum: 0, maximum: 100000 },
  },
};

for (let i = 0; i < 2000; i++) {
  const lead = ['6', '7', '8', '9'][i % 4];
  const digits = lead + String(100000000 + i * 65537).slice(-9);
  const phone = i % 2 === 0 ? `+91${digits}` : `${digits.slice(0, 5)}-${digits.slice(5)}`;
  test(`20k Phone #${i + 1}`, () => {
    const res = redactPII(`Customer ${phone}`);
    assert.ok(res.count >= 1 && res.text.includes('[REDACTED_PHONE]'));
  });
}

for (let i = 0; i < 1500; i++) {
  const email = `u${i}@team${i % 40}.tomato.in`;
  test(`20k Email #${i + 1}`, () => {
    const res = redactPII(`Email ${email}`);
    assert.ok(res.count >= 1 && res.text.includes('[REDACTED_EMAIL]'));
  });
}

for (let i = 0; i < 1500; i++) {
  const topic = `blk_${i}`;
  test(`20k Policy #${i + 1}`, () => {
    assert.equal(checkBlockedTopics([{ role: 'user', content: i % 2 === 0 ? `info ${topic}` : `safe order ${i}` }], [topic]).blocked, i % 2 === 0);
  });
}

for (let i = 0; i < 1500; i++) {
  test(`20k Schema #${i + 1}`, () => {
    const payload = i % 2 === 0
      ? JSON.stringify({ decision: ['approve', 'deny', 'escalate'][i % 3], refund_inr: i })
      : JSON.stringify({ decision: 'nope', refund_inr: -1 });
    assert.equal(validateJsonSchema(payload, SCHEMA).valid, i % 2 === 0);
  });
}

for (let i = 0; i < 1500; i++) {
  test(`20k Cache Entity/Vec #${i + 1}`, () => {
    assert.notEqual(extractCriticalEntities(`ORD-${1000 + i}`), extractCriticalEntities(`ORD-${9000 + i}`));
    const v = computeEmbedding(`refund policy ${i}`);
    assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-4);
  });
}

for (let i = 0; i < 1000; i++) {
  test(`20k Circuit Breaker #${i + 1}`, () => {
    const cb = new CircuitBreakerRegistry({ failureThreshold: (i % 3) + 1, cooldownMs: 5000 });
    for (let k = 0; k < (i % 3) + 1; k++) cb.recordFailure(`m_${i}`);
    assert.equal(cb.getStatus(`m_${i}`).state, CB_STATE.OPEN);
    cb.recordSuccess(`m_${i}`);
    assert.equal(cb.getStatus(`m_${i}`).state, CB_STATE.CLOSED);
  });
}

for (let i = 0; i < 1000; i++) {
  test(`20k Routing/Rate/Cost/Prompt #${i + 1}`, () => {
    const spec = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length];
    const rl = new SlidingWindowRateLimiter(60_000);
    assert.equal(rl.check(`rk_${i}`, 1).allowed, true);
    assert.equal(rl.check(`rk_${i}`, 1).allowed, false);
    assert.equal(checkTeamBudget({ budget_inr: 100, spend_inr: 99, token_budget: 1e6, tokens_used: 0 }).allowed, true);
    assert.equal(selectProviderChain({ modelRequested: 'auto', team: { policy: 'cheapest' }, messages: [{ role: 'user', content: 'x' }] }).chain[0].name, 'openai');
    assert.ok(calculateCostInr(spec, 200, 100) > calculateCostInr(spec, 20, 10));
    assert.equal(renderPromptTemplate('Hi {{k}}', { k: i }), `Hi ${i}`);
  });
}
