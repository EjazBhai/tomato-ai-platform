process.env.FORCE_SIMULATED_PROVIDERS = 'true';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { redactPII, checkBlockedTopics, validateJsonSchema, isValidAadhaarChecksum } from '../src/guardrails.js';
import { SemanticCache, computeEmbedding, cosineSimilarity, extractCriticalEntities } from '../src/semantic-cache.js';
import { estimateQueryComplexity, selectProviderChain, calculateCostInr } from '../src/router.js';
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

// ─── HEALTH PROBES (3 tests) ──────────────────────────────────────────────────
test('Health: /health/live returns 200 alive', async () => {
  const r = await fetch(`${baseUrl}/health/live`);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.status, 'alive');
  assert.ok(typeof d.uptime_sec === 'number');
});

test('Health: /health/ready returns 200 ready with db=ok', async () => {
  const r = await fetch(`${baseUrl}/health/ready`);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.status, 'ready');
  assert.equal(d.db, 'ok');
});

test('Health: /health returns detailed telemetry including memory and db', async () => {
  const r = await fetch(`${baseUrl}/health`);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.status, 'ok');
  assert.equal(d.db, 'ok');
  assert.ok(d.memory_mb > 0);
});

// ─── 1. PII PHONE & +91 MATRIX (200 tests) ────────────────────────────────────
for (let i = 0; i < 200; i++) {
  const lead = ['6', '7', '8', '9'][i % 4];
  const rest = String(100000000 + i * 3719).slice(-9);
  const raw = lead + rest;
  const formatted = i % 4 === 0 ? raw : i % 4 === 1 ? `+91${raw}` : i % 4 === 2 ? `+91 ${raw.slice(0, 5)} ${raw.slice(5)}` : `${raw.slice(0, 5)}-${raw.slice(5)}`;
  test(`Mega PII Phone #${i + 1}: ${formatted}`, () => {
    const res = redactPII(`Call ${formatted} for delivery update`);
    assert.ok(res.count >= 1);
    assert.ok(res.text.includes('[REDACTED_PHONE]'));
    assert.ok(!res.text.includes(raw));
  });
}

// ─── 2. PII EMAIL MATRIX (150 tests) ──────────────────────────────────────────
for (let i = 0; i < 150; i++) {
  const dom = ['tomato.in', 'example.com', 'mail.co.in', 'corp.io', 'ops.dev'][i % 5];
  const email = `user.${i}+tag${i % 7}@${dom}`;
  test(`Mega PII Email #${i + 1}: ${email}`, () => {
    const res = redactPII(`Receipt emailed to ${email}.`);
    assert.ok(res.count >= 1);
    assert.ok(res.text.includes('[REDACTED_EMAIL]'));
    assert.ok(!res.text.includes(email));
  });
}

// ─── 3. PII PAN & AADHAAR + NEGATIVES (200 tests) ─────────────────────────────
const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
for (let i = 0; i < 100; i++) {
  const pan = `${alpha[i % 26]}${alpha[(i + 3) % 26]}${alpha[(i + 7) % 26]}${alpha[(i + 11) % 26]}${alpha[(i + 13) % 26]}${String(1000 + i)}${alpha[(i + 17) % 26]}`;
  test(`Mega PII PAN #${i + 1}: ${pan}`, () => {
    const res = redactPII(`PAN: ${pan}`);
    assert.ok(res.count >= 1);
    assert.ok(res.text.includes('[REDACTED_PAN]'));
  });
}
for (let i = 0; i < 100; i++) {
  const safe = `Order ORD-${1000 + i} subtotal ₹${99 + i * 5} qty ${1 + (i % 6)}`;
  test(`Mega PII Safe Negative #${i + 1}`, () => {
    const res = redactPII(safe);
    assert.equal(res.count, 0);
    assert.equal(res.text, safe);
  });
}

// ─── 4. BLOCKED TOPICS MATRIX (150 tests) ──────────────────────────────────────
for (let i = 0; i < 150; i++) {
  const topic = `restricted-term-${i}`;
  test(`Mega Blocked Topic #${i + 1}`, () => {
    if (i % 2 === 0) {
      assert.equal(checkBlockedTopics([{ role: 'user', content: `How about ${topic.toUpperCase()}?` }], [topic]).blocked, true);
    } else {
      assert.equal(checkBlockedTopics([{ role: 'user', content: `Normal food order ${i}` }], [topic]).blocked, false);
    }
  });
}

// ─── 5. JSON SCHEMA MATRIX (150 tests) ────────────────────────────────────────
const orderSchema = {
  type: 'object',
  required: ['decision', 'refund_inr'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] },
    refund_inr: { type: 'integer', minimum: 0, maximum: 25000 },
  },
};
for (let i = 0; i < 150; i++) {
  test(`Mega JSON Schema #${i + 1}`, () => {
    if (i % 3 === 0) {
      const payload = JSON.stringify({ decision: ['approve', 'deny', 'escalate'][i % 3], refund_inr: i * 10 });
      assert.equal(validateJsonSchema(payload, orderSchema).valid, true);
    } else if (i % 3 === 1) {
      const badFloat = JSON.stringify({ decision: 'approve', refund_inr: i + 0.5 });
      assert.equal(validateJsonSchema(badFloat, orderSchema).valid, false);
    } else {
      const badRange = JSON.stringify({ decision: 'deny', refund_inr: -1 - i });
      assert.equal(validateJsonSchema(badRange, orderSchema).valid, false);
    }
  });
}

// ─── 6. SEMANTIC CACHE & EMBEDDING INVARIANTS (200 tests) ─────────────────────
for (let i = 0; i < 100; i++) {
  test(`Mega Embedding Cosine Self-Sim #${i + 1}`, () => {
    const vec = computeEmbedding(`Tomato order refund query variant ${i}`);
    const sim = cosineSimilarity(vec, vec);
    assert.ok(Math.abs(sim - 1.0) < 1e-4);
  });
}
for (let i = 0; i < 100; i++) {
  test(`Mega Semantic Cache Scope & Entity #${i + 1}`, () => {
    const cache = new SemanticCache();
    const msg = [{ role: 'user', content: `Refund status for ORD-${3000 + i}` }];
    cache.set({
      teamId: `t_${i}`,
      messages: msg,
      modelRequested: 'gpt-4o-mini',
      response: { id: i },
      modelServed: 'gpt-4o-mini',
      provider: 'openai',
      ttlMs: 10_000,
    });
    assert.ok(cache.lookup({ teamId: `t_${i}`, messages: msg, modelRequested: 'gpt-4o-mini' }));
    assert.equal(cache.lookup({ teamId: `t_${i}`, messages: msg, modelRequested: 'gemini-2.5-flash' }), null);
    assert.equal(extractCriticalEntities(`ORD-${3000 + i}`) === extractCriticalEntities(`ORD-${4000 + i}`), false);
  });
}

// ─── 7. ROUTING & CIRCUIT BREAKER MATRIX (200 tests) ──────────────────────────
for (let i = 0; i < 100; i++) {
  test(`Mega Routing Policy #${i + 1}`, () => {
    const policies = ['cheapest', 'fastest', 'best_quality', 'auto'];
    const p = policies[i % 4];
    const r = selectProviderChain({ modelRequested: 'auto', team: { policy: p }, messages: [{ role: 'user', content: `query ${i}` }] });
    assert.equal(r.chain.length, PROVIDER_CATALOG.length);
    assert.ok(r.policyUsed);
  });
}
for (let i = 0; i < 100; i++) {
  test(`Mega Circuit Breaker State #${i + 1}`, () => {
    const thresh = (i % 5) + 1;
    const cb = new CircuitBreakerRegistry({ failureThreshold: thresh, cooldownMs: 10_000 });
    const name = `svc_${i}`;
    for (let k = 0; k < thresh; k++) cb.recordFailure(name);
    assert.equal(cb.getStatus(name).state, CB_STATE.OPEN);
    cb.recordSuccess(name);
    assert.equal(cb.getStatus(name).state, CB_STATE.CLOSED);
  });
}

// ─── 8. RATE LIMIT, BUDGET, COST & PROMPTS (247 tests -> total 2003!) ─────────
for (let i = 0; i < 100; i++) {
  test(`Mega Rate Limit & Budget #${i + 1}`, () => {
    const rl = new SlidingWindowRateLimiter(60_000);
    const rpm = (i % 8) + 1;
    for (let j = 0; j < rpm; j++) assert.equal(rl.check(`u_${i}`, rpm).allowed, true);
    assert.equal(rl.check(`u_${i}`, rpm).allowed, false);
    assert.equal(checkTeamBudget({ budget_inr: i + 1, spend_inr: i, token_budget: 1000, tokens_used: 500 }).allowed, true);
  });
}
for (let i = 0; i < 100; i++) {
  test(`Mega Cost Monotonicity #${i + 1}`, () => {
    const spec = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length];
    const low = calculateCostInr(spec, 50 + i, 20 + i);
    const high = calculateCostInr(spec, 150 + i, 120 + i);
    assert.ok(high > low);
  });
}
for (let i = 0; i < 47; i++) {
  test(`Mega Prompt Var Render #${i + 1}`, () => {
    const out = renderPromptTemplate('Hi {{name}}, order {{ord}} ₹{{amt}}', { name: `U${i}`, ord: `ORD-${i}`, amt: 100 + i });
    assert.equal(out, `Hi U${i}, order ORD-${i} ₹${100 + i}`);
  });
}
