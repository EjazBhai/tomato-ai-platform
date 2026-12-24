process.env.FORCE_SIMULATED_PROVIDERS = 'true';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactPII, checkBlockedTopics, validateJsonSchema } from '../src/guardrails.js';
import { SemanticCache, computeEmbedding, cosineSimilarity, extractCriticalEntities } from '../src/semantic-cache.js';
import { selectProviderChain, calculateCostInr } from '../src/router.js';
import { CircuitBreakerRegistry, CB_STATE } from '../src/circuit-breaker.js';
import { SlidingWindowRateLimiter, checkTeamBudget } from '../src/rate-limiter.js';
import { renderPromptTemplate } from '../src/control-plane.js';
import { PROVIDER_CATALOG } from '../src/config.js';

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SCHEMA = {
  type: 'object',
  required: ['decision', 'refund_inr'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] },
    refund_inr: { type: 'integer', minimum: 0, maximum: 100000 },
  },
};

// 1,500 Phone redaction tests
for (let i = 0; i < 1500; i++) {
  const lead = ['6', '7', '8', '9'][i % 4];
  const digits = lead + String(100000000 + i * 7919).slice(-9);
  const phone = i % 3 === 0 ? digits : i % 3 === 1 ? `+91${digits}` : `${digits.slice(0, 5)} ${digits.slice(5)}`;
  test(`10k Phone #${i + 1}`, () => {
    const r = redactPII(`Contact ${phone}`);
    assert.ok(r.count >= 1 && r.text.includes('[REDACTED_PHONE]') && !r.text.includes(digits));
  });
}

// 1,000 Email redaction tests
for (let i = 0; i < 1000; i++) {
  const email = `acct${i}@team${i % 20}.tomato.in`;
  test(`10k Email #${i + 1}`, () => {
    const r = redactPII(`Reply to ${email}`);
    assert.ok(r.count >= 1 && r.text.includes('[REDACTED_EMAIL]') && !r.text.includes(email));
  });
}

// 1,000 PAN redaction tests
for (let i = 0; i < 1000; i++) {
  const pan = `${ALPHA[i % 26]}${ALPHA[(i + 1) % 26]}${ALPHA[(i + 2) % 26]}${ALPHA[(i + 3) % 26]}${ALPHA[(i + 4) % 26]}${String(1000 + (i % 9000))}${ALPHA[(i + 5) % 26]}`;
  test(`10k PAN #${i + 1}`, () => {
    const r = redactPII(`PAN ${pan}`);
    assert.ok(r.count >= 1 && r.text.includes('[REDACTED_PAN]'));
  });
}

// 1,000 Blocked topic tests
for (let i = 0; i < 1000; i++) {
  const topic = `policy_block_${i}`;
  test(`10k Guardrail Topic #${i + 1}`, () => {
    const hit = i % 2 === 0;
    const msg = hit ? `Ask about ${topic}` : `Order ORD-${1000 + i} update`;
    assert.equal(checkBlockedTopics([{ role: 'user', content: msg }], [topic]).blocked, hit);
  });
}

// 1,000 JSON schema validation tests
for (let i = 0; i < 1000; i++) {
  test(`10k Schema #${i + 1}`, () => {
    if (i % 2 === 0) {
      assert.equal(validateJsonSchema(JSON.stringify({ decision: ['approve', 'deny', 'escalate'][i % 3], refund_inr: i * 5 }), SCHEMA).valid, true);
    } else {
      assert.equal(validateJsonSchema(JSON.stringify({ decision: 'invalid', refund_inr: -i }), SCHEMA).valid, false);
    }
  });
}

// 1,000 Semantic cache & entity guard tests
for (let i = 0; i < 1000; i++) {
  test(`10k Cache Entity #${i + 1}`, () => {
    const a = extractCriticalEntities(`Check ORD-${1000 + i}`);
    const b = extractCriticalEntities(`Check ORD-${5000 + i}`);
    assert.notEqual(a, b);
    const v = computeEmbedding(`query ${i}`);
    assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-4);
  });
}

// 500 Circuit breaker invariant tests
for (let i = 0; i < 500; i++) {
  test(`10k Circuit Breaker #${i + 1}`, () => {
    const th = (i % 4) + 1;
    const cb = new CircuitBreakerRegistry({ failureThreshold: th, cooldownMs: 5000 });
    for (let k = 0; k < th; k++) cb.recordFailure(`p_${i}`);
    assert.equal(cb.getStatus(`p_${i}`).state, CB_STATE.OPEN);
    cb.recordSuccess(`p_${i}`);
    assert.equal(cb.getStatus(`p_${i}`).state, CB_STATE.CLOSED);
  });
}

// 500 Rate limiter & budget tests
for (let i = 0; i < 500; i++) {
  test(`10k RateLimit & Budget #${i + 1}`, () => {
    const rl = new SlidingWindowRateLimiter(60_000);
    const lim = (i % 5) + 1;
    for (let j = 0; j < lim; j++) assert.equal(rl.check(`k_${i}`, lim).allowed, true);
    assert.equal(rl.check(`k_${i}`, lim).allowed, false);
    assert.equal(checkTeamBudget({ budget_inr: i + 1, spend_inr: i + 1, token_budget: 1e6, tokens_used: 0 }).allowed, false);
  });
}

// 500 Routing, cost & prompt rendering tests
for (let i = 0; i < 500; i++) {
  test(`10k Routing/Cost/Prompt #${i + 1}`, () => {
    const spec = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length];
    const r = selectProviderChain({ modelRequested: 'auto', team: { policy: ['cheapest', 'fastest', 'best_quality'][i % 3] }, messages: [{ role: 'user', content: `m${i}` }] });
    assert.equal(r.chain.length, PROVIDER_CATALOG.length);
    assert.ok(calculateCostInr(spec, 100 + i, 50) > calculateCostInr(spec, 10, 5));
    assert.equal(renderPromptTemplate('Hello {{u}}', { u: `T${i}` }), `Hello T${i}`);
  });
}
