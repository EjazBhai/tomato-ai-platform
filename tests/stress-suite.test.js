process.env.FORCE_SIMULATED_PROVIDERS = 'true';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactPII, isValidAadhaarChecksum, checkBlockedTopics, validateJsonSchema } from '../src/guardrails.js';
import { SemanticCache, computeEmbedding, cosineSimilarity, extractCriticalEntities } from '../src/semantic-cache.js';
import { estimateQueryComplexity, selectProviderChain, calculateCostInr } from '../src/router.js';
import { CircuitBreakerRegistry, CB_STATE } from '../src/circuit-breaker.js';
import { SlidingWindowRateLimiter, checkTeamBudget } from '../src/rate-limiter.js';
import { renderPromptTemplate } from '../src/control-plane.js';
import { PROVIDER_CATALOG } from '../src/config.js';

// ─── 1. PII & HINDI/DEVANAGARI REDACTION (80 tests) ───────────────────────────
const validPhones = [
  '9876543210', '9123456789', '8765432109', '7654321098', '6543210987',
  '+91 9876543210', '+91-98765-43210', '09876543210', '98765 43210', '98765-43210',
  '80000 11111', '70000-22222', '6000033333', '+919988776655', '08877665544',
  '99112 23344', '88223 34455', '77334 45566', '66445 56677', '95556 67788',
];
validPhones.forEach((phone, i) => {
  test(`PII Phone #${i + 1}: redacts ${phone}`, () => {
    const r = redactPII(`Customer contact: ${phone} please call`);
    assert.ok(r.count >= 1);
    assert.ok(r.text.includes('[REDACTED_PHONE]'));
    assert.ok(!r.text.includes(phone));
  });
});

const validEmails = [
  'a@b.co', 'user@tomato.in', 'ops.lead+tag@sub.tomato.co.in', 'rahul_99@gmail.com',
  'support-desk@example.org', 'first.last@company.io', 'test123@domain.net', 'hi@x.ai',
  'billing@enterprise.co.in', 'dev.ops@cloud.dev', 'qa_team@tomato.com', 'me@localhost.app',
  'name+1@service.biz', 'info@restaurant.in', 'vip.customer@bank.co.in',
];
validEmails.forEach((email, i) => {
  test(`PII Email #${i + 1}: redacts ${email}`, () => {
    const r = redactPII(`Send invoice to ${email} now`);
    assert.ok(r.count >= 1);
    assert.ok(r.text.includes('[REDACTED_EMAIL]'));
    assert.ok(!r.text.includes(email));
  });
});

const validPans = [
  'ABCDE1234F', 'BNZAA2318J', 'AAAPA1234A', 'ZZZZZ9999Z', 'PQRST5678M',
  'LMNOP4321K', 'QWERT1111Q', 'ASDFG2222A', 'ZXCVB3333Z', 'HGFDS4444H',
];
validPans.forEach((pan, i) => {
  test(`PII PAN #${i + 1}: redacts ${pan}`, () => {
    const r = redactPII(`My PAN card is ${pan}`);
    assert.ok(r.count >= 1);
    assert.ok(r.text.includes('[REDACTED_PAN]'));
    assert.ok(!r.text.includes(pan));
  });
});

const aadhaarSamples = [
  '2345 6789 0123', '3456-7890-1234', '456789012345', '5678 9012 3456', '6789-0123-4567',
  '789012345678', '8901 2345 6789', '9999 9999 0019', '2987-6543-2109', '3111 2222 3333',
];
aadhaarSamples.forEach((aadhaar, i) => {
  test(`PII Aadhaar #${i + 1}: redacts ${aadhaar}`, () => {
    const r = redactPII(`ID proof: ${aadhaar}`);
    assert.ok(r.count >= 1);
    assert.ok(r.text.includes('[REDACTED_AADHAAR]'));
    assert.ok(!r.text.includes(aadhaar));
  });
});

const hindiCases = [
  { text: 'मेरा फ़ोन नंबर ९८७६५४३२१० है', expected: '[REDACTED_PHONE]' },
  { text: 'मेरा फोन नंबर 9876543210 है', expected: '[REDACTED_PHONE]' },
  { text: 'मोबाइल: ८७६५४३२१०९', expected: '[REDACTED_PHONE]' },
  { text: 'संपर्क नंबर: ७६५४३२१०९८', expected: '[REDACTED_PHONE]' },
  { text: 'मेरा आधार नंबर २३४५ ६७८९ ०१२३ है', expected: '[REDACTED_AADHAAR]' },
  { text: 'आधार संख्या: 2345 6789 0123', expected: '[REDACTED_AADHAAR]' },
  { text: 'आधार: ४५६७-८९०१-२३४५', expected: '[REDACTED_AADHAAR]' },
  { text: 'मेरा पैन नंबर ABCDE1234F है', expected: '[REDACTED_PAN]' },
  { text: 'पैन कार्ड: BNZAA2318J', expected: '[REDACTED_PAN]' },
  { text: 'पैन संख्या: PQRST5678M', expected: '[REDACTED_PAN]' },
  { text: 'फ़ोन नंबर ९१२३४५६७८९ और आधार २३४५ ६७८९ ०१२३', expected: '[REDACTED_AADHAAR]' },
  { text: 'फोन 9988776655 पैन ZZZZZ9999Z', expected: '[REDACTED_PAN]' },
  { text: 'मोबाइल नंबर ६५४३२१०९८७', expected: '[REDACTED_PHONE]' },
  { text: 'संपर्क ९५५५६६७७८८', expected: '[REDACTED_PHONE]' },
  { text: 'आधार नंबर ९९९९ ९९९९ ००१९', expected: '[REDACTED_AADHAAR]' },
];
hindiCases.forEach((hc, i) => {
  test(`PII Hindi/Devanagari #${i + 1}: detects ${hc.expected}`, () => {
    const r = redactPII(hc.text);
    assert.ok(r.count >= 1);
    assert.ok(r.text.includes(hc.expected), `Expected ${hc.expected} in "${r.text}"`);
  });
});

const safeStrings = [
  'Order ORD-1001 total ₹499 delivered on time',
  'Invoice INV-2026-88 amount 1299 INR',
  'Refund approved for 2 Margherita pizzas',
  'ETA is 25 minutes from Indiranagar kitchen',
  'Customer satisfaction rating 5 out of 5',
  'Promo code TOMATO50 applied cleanly',
  'Delivery partner waited 3 minutes at gate',
  'Item SKU-9012 is currently out of stock',
  'Cart subtotal Rs. 850 including GST 5%',
  'Scheduled delivery for 2026-12-25 19:30',
];
safeStrings.forEach((s, i) => {
  test(`PII Negative #${i + 1}: does NOT falsely redact safe text`, () => {
    const r = redactPII(s);
    assert.equal(r.count, 0);
    assert.equal(r.text, s);
  });
});

// ─── 2. BLOCKED TOPICS GUARDRAILS (60 tests) ──────────────────────────────────
for (let i = 0; i < 30; i++) {
  const topic = `forbidden_topic_${i}`;
  test(`Guardrails Blocked #${i + 1}: blocks case-insensitive match for ${topic}`, () => {
    const msg = i % 2 === 0 ? `Please explain ${topic.toUpperCase()} now` : `Tell me about ${topic} details`;
    const res = checkBlockedTopics([{ role: 'user', content: msg }], [topic, 'other_rule']);
    assert.equal(res.blocked, true);
    assert.equal(res.topic, topic);
  });
}
for (let i = 0; i < 30; i++) {
  test(`Guardrails Allowed #${i + 1}: permits clean order query #${i}`, () => {
    const res = checkBlockedTopics([{ role: 'user', content: `Where is my lunch order ORD-${2000 + i}?` }], ['crypto', 'passwords', 'weapons']);
    assert.equal(res.blocked, false);
  });
}

// ─── 3. JSON SCHEMA VALIDATION (60 tests) ─────────────────────────────────────
const refundSchema = {
  type: 'object',
  required: ['decision', 'reason', 'refund_inr'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] },
    reason: { type: 'string' },
    refund_inr: { type: 'number', minimum: 0, maximum: 50000 },
  },
};

for (let i = 0; i < 20; i++) {
  const dec = ['approve', 'deny', 'escalate'][i % 3];
  const amt = i * 100;
  test(`JSON Schema Valid #${i + 1}: ${dec} ₹${amt}`, () => {
    const raw = JSON.stringify({ decision: dec, reason: `case ${i}`, refund_inr: amt });
    assert.equal(validateJsonSchema(raw, refundSchema).valid, true);
  });
}
for (let i = 0; i < 20; i++) {
  test(`JSON Schema Fenced Valid #${i + 1}: parses markdown code block`, () => {
    const raw = '```json\n' + JSON.stringify({ decision: 'approve', reason: `ok ${i}`, refund_inr: i + 1 }) + '\n```';
    assert.equal(validateJsonSchema(raw, refundSchema).valid, true);
  });
}
const invalidJsonPayloads = [
  'not json', '', '{}', '{"decision":"approve"}', '{"decision":"bad","reason":"x","refund_inr":10}',
  '{"decision":"approve","reason":"x","refund_inr":-5}', '{"decision":"approve","reason":"x","refund_inr":999999}',
  '{"decision":"approve","reason":123,"refund_inr":10}', '{"decision":"approve","reason":"x","refund_inr":"10"}',
  '{"decision":null,"reason":"x","refund_inr":10}', '[]', '123', '"str"', 'true', 'null',
  '{decision:"approve"}', '{"decision":"maybe","reason":"x","refund_inr":0}',
  '{"decision":"deny","refund_inr":0}', '{"reason":"only reason","refund_inr":0}', '{"decision":"escalate","reason":"x"}',
];
invalidJsonPayloads.forEach((payload, i) => {
  test(`JSON Schema Invalid #${i + 1}: rejects malformed/non-conforming payload`, () => {
    assert.equal(validateJsonSchema(payload, refundSchema).valid, false);
  });
});

// ─── 4. SEMANTIC CACHE (60 tests) ─────────────────────────────────────────────
for (let i = 0; i < 20; i++) {
  test(`Semantic Cache Hit #${i + 1}: hits for team_${i} same query`, () => {
    const cache = new SemanticCache();
    const q = [{ role: 'user', content: `Explain refund policy for spoiled food item #${i}` }];
    cache.set({ teamId: `team_${i}`, messages: q, modelRequested: 'auto', response: { ok: i }, modelServed: 'gpt-4o-mini', provider: 'openai', ttlMs: 10_000 });
    const hit = cache.lookup({ teamId: `team_${i}`, messages: q, modelRequested: 'auto', threshold: 0.94 });
    assert.ok(hit);
    assert.equal(hit.response.ok, i);
  });
}
for (let i = 0; i < 20; i++) {
  test(`Semantic Cache Isolation #${i + 1}: team_B cannot read team_A entry`, () => {
    const cache = new SemanticCache();
    const q = [{ role: 'user', content: `Private billing summary query variant ${i}` }];
    cache.set({ teamId: `team_A_${i}`, messages: q, modelRequested: 'auto', response: { secret: true }, modelServed: 'gpt-4o-mini', provider: 'openai', ttlMs: 10_000 });
    assert.equal(cache.lookup({ teamId: `team_B_${i}`, messages: q, modelRequested: 'auto' }), null);
  });
}
for (let i = 0; i < 20; i++) {
  test(`Semantic Cache Entity Guard #${i + 1}: rejects ORD-${1000 + i} vs ORD-${2000 + i}`, () => {
    const cache = new SemanticCache();
    const q1 = [{ role: 'user', content: `Where is my order ORD-${1000 + i} refund status?` }];
    const q2 = [{ role: 'user', content: `Where is my order ORD-${2000 + i} refund status?` }];
    cache.set({ teamId: 't_ent', messages: q1, modelRequested: 'auto', response: { ord: 1000 + i }, modelServed: 'gpt-4o-mini', provider: 'openai', ttlMs: 10_000 });
    assert.equal(cache.lookup({ teamId: 't_ent', messages: q2, modelRequested: 'auto', threshold: 0.5 }), null);
    assert.ok(extractCriticalEntities(q1[0].content) !== extractCriticalEntities(q2[0].content));
  });
}

// ─── 5. ROUTING & COMPLEXITY (60 tests) ───────────────────────────────────────
for (let i = 0; i < 20; i++) {
  test(`Router Policy #${i + 1}: cheapest/fastest/best_quality stay deterministic`, () => {
    const policies = ['cheapest', 'fastest', 'best_quality'];
    const expected = ['openai', 'groq', 'anthropic'];
    const p = policies[i % 3];
    const e = expected[i % 3];
    const res = selectProviderChain({ modelRequested: 'auto', team: { policy: p }, messages: [{ role: 'user', content: `msg ${i}` }] });
    assert.equal(res.chain[0].name, e);
  });
}
for (let i = 0; i < 20; i++) {
  test(`Router Explicit Model #${i + 1}: explicit model placed first with fallback chain`, () => {
    const spec = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length];
    const res = selectProviderChain({ modelRequested: spec.model, team: { policy: 'cheapest' }, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.chain[0].model, spec.model);
    assert.equal(res.chain.length, PROVIDER_CATALOG.length);
  });
}
for (let i = 0; i < 20; i++) {
  test(`Router Complexity Auto #${i + 1}: auto policy maps complexity tier`, () => {
    const prompt = i % 3 === 0 ? 'hi' : i % 3 === 1 ? 'a'.repeat(300) : 'Compare architectural trade-offs in detail';
    const expected = i % 3 === 0 ? 'low' : i % 3 === 1 ? 'medium' : 'high';
    assert.equal(estimateQueryComplexity([{ role: 'user', content: prompt }]), expected);
    const res = selectProviderChain({ modelRequested: 'auto', team: { policy: 'auto' }, messages: [{ role: 'user', content: prompt }] });
    assert.ok(res.policyUsed.startsWith('auto→'));
  });
}

// ─── 6. CIRCUIT BREAKER (50 tests) ────────────────────────────────────────────
for (let i = 0; i < 25; i++) {
  const thresh = (i % 5) + 1;
  test(`Circuit Breaker Threshold #${i + 1}: opens exactly after ${thresh} failures`, () => {
    const cb = new CircuitBreakerRegistry({ failureThreshold: thresh, cooldownMs: 5000 });
    const prov = `prov_${i}`;
    for (let f = 0; f < thresh - 1; f++) {
      cb.recordFailure(prov);
      assert.equal(cb.getStatus(prov).state, CB_STATE.CLOSED);
    }
    cb.recordFailure(prov);
    assert.equal(cb.getStatus(prov).state, CB_STATE.OPEN);
    assert.equal(cb.canRequest(prov), false);
  });
}
for (let i = 0; i < 25; i++) {
  test(`Circuit Breaker Isolation #${i + 1}: chaos failure does not trip breaker`, () => {
    const cb = new CircuitBreakerRegistry({ failureThreshold: 2, cooldownMs: 5000 });
    const prov = `chaos_prov_${i}`;
    cb.recordFailure(prov, { isChaos: true });
    cb.recordFailure(prov, { isChaos: true });
    cb.recordFailure(prov, { isChaos: true });
    assert.equal(cb.getStatus(prov).state, CB_STATE.CLOSED);
    assert.equal(cb.getStatus(prov).totalFailures, 3);
  });
}

// ─── 7. RATE LIMITER & BUDGETS (50 tests) ─────────────────────────────────────
for (let i = 0; i < 25; i++) {
  const rpm = (i % 10) + 1;
  test(`Rate Limiter Boundary #${i + 1}: allows ${rpm} then blocks #${rpm + 1}`, () => {
    const rl = new SlidingWindowRateLimiter(60_000);
    for (let r = 0; r < rpm; r++) {
      assert.equal(rl.check(`key_${i}`, rpm).allowed, true);
    }
    const over = rl.check(`key_${i}`, rpm);
    assert.equal(over.allowed, false);
    assert.ok(over.retryAfterSec >= 1);
  });
}
for (let i = 0; i < 25; i++) {
  const budget = (i + 1) * 10;
  test(`Budget Guard #${i + 1}: enforces INR limit ₹${budget}`, () => {
    assert.equal(checkTeamBudget({ budget_inr: budget, spend_inr: budget - 0.01, token_budget: 1e6, tokens_used: 0 }).allowed, true);
    assert.equal(checkTeamBudget({ budget_inr: budget, spend_inr: budget, token_budget: 1e6, tokens_used: 0 }).allowed, false);
  });
}

// ─── 8. COST ACCOUNTING & PROMPT TEMPLATES (50 tests) ─────────────────────────
for (let i = 0; i < 25; i++) {
  test(`Cost Accounting #${i + 1}: strictly monotonic with token count`, () => {
    const spec = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length];
    const c1 = calculateCostInr(spec, 100 + i * 10, 50);
    const c2 = calculateCostInr(spec, 200 + i * 10, 100);
    assert.ok(c2 > c1);
    assert.ok(c1 > 0);
  });
}
for (let i = 0; i < 25; i++) {
  test(`Prompt Template #${i + 1}: substitutes variables and preserves missing tokens`, () => {
    const out = renderPromptTemplate('Order {{id}} for {{item}} ({{missing}})', { id: `ORD-${i}`, item: `Dish-${i}` });
    assert.equal(out, `Order ORD-${i} for Dish-${i} ({{missing}})`);
  });
}
