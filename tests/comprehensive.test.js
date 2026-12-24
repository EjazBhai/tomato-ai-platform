process.env.FORCE_SIMULATED_PROVIDERS = 'true';
process.env.ENABLE_EVAL_HOOKS = 'true';
const ADMIN_KEY = 'test-admin-secret-comp';
process.env.ADMIN_API_KEY = ADMIN_KEY;
const adminHeaders = { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY };

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { CircuitBreakerRegistry, CB_STATE } from '../src/circuit-breaker.js';
import { redactPII, isValidAadhaarChecksum, checkBlockedTopics, validateJsonSchema } from '../src/guardrails.js';
import { SlidingWindowRateLimiter, checkTeamBudget } from '../src/rate-limiter.js';
import { SemanticCache, computeEmbedding, cosineSimilarity, extractCriticalEntities } from '../src/semantic-cache.js';
import { estimateQueryComplexity, selectProviderChain } from '../src/router.js';
import { renderPromptTemplate } from '../src/control-plane.js';
import { runRefundAgent } from '../services/refund-agent/index.js';

let app;
let baseUrl;

async function createTeam(opts = {}) {
  const res = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ rpm: 200, budget_inr: 500, ...opts }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

before(async () => {
  app = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => app.server.listen(0, resolve));
  const { port } = app.server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (app) await app.stop();
});

// ─── AUTH & HTTP CONTRACT ─────────────────────────────────────────────────────
test('Auth: missing Bearer header returns 401', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 401);
});

test('Auth: invalid API key returns 401', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tm_fake_invalid_key' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 401);
});

test('Contract: GET /v1/chat/completions returns 405 with helpful POST hint', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`);
  assert.equal(res.status, 405);
  const body = await res.json();
  assert.match(body.error.message, /POST/i);
});

test('Contract: GET /v1/models lists auto and all providers', async () => {
  const res = await fetch(`${baseUrl}/v1/models`);
  assert.equal(res.status, 200);
  const data = await res.json();
  const ids = data.data.map((m) => m.id);
  assert.ok(ids.includes('auto'));
  assert.ok(ids.includes('gemini-2.5-flash'));
  assert.ok(ids.includes('gpt-4o-mini'));
  assert.ok(ids.includes('claude-3-5-sonnet'));
  assert.ok(ids.includes('llama-3.3-70b'));
});

test('Contract: GET /health returns ok and telemetry status', async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.status, 'ok');
  assert.ok(data.providers.length >= 4);
  assert.ok(data.cache);
  assert.ok(data.trace_pipeline);
});

// ─── ROUTING & RESILIENCE (M2) ────────────────────────────────────────────────
test('Routing: cheapest selects openai, fastest selects groq, best_quality selects anthropic', () => {
  const c1 = selectProviderChain({ modelRequested: 'auto', team: { policy: 'cheapest' }, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(c1.chain[0].name, 'openai');

  const c2 = selectProviderChain({ modelRequested: 'auto', team: { policy: 'fastest' }, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(c2.chain[0].name, 'groq');

  const c3 = selectProviderChain({ modelRequested: 'auto', team: { policy: 'best_quality' }, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(c3.chain[0].name, 'anthropic');
});

test('Routing: auto complexity estimator differentiates low/medium/high prompts', () => {
  assert.equal(estimateQueryComplexity([{ role: 'user', content: 'Hi' }]), 'low');
  assert.equal(estimateQueryComplexity([{ role: 'user', content: 'x'.repeat(300) }]), 'medium');
  assert.equal(estimateQueryComplexity([{ role: 'user', content: 'Compare architectural trade-offs and legal contract' }]), 'high');
  assert.equal(estimateQueryComplexity([{ role: 'user', content: 'hi' }], [{ type: 'function' }]), 'medium');
});

test('Routing: A/B config routes traffic with abVariant tag', () => {
  const { policyUsed, abVariant } = selectProviderChain({
    modelRequested: 'auto',
    team: { policy: 'cheapest', ab_config: { variants: [{ name: 'exp_fast', policy: 'fastest', weight: 1.0 }] } },
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(policyUsed, 'fastest');
  assert.equal(abVariant, 'exp_fast');
});

test('Chaos: fail-provider=groq and fail-provider=gemini both recover with HTTP 200', async () => {
  const { api_key } = await createTeam({ policy: 'fastest' });
  const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}`, 'x-tomato-chaos': 'fail-provider=groq' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Chaos groq test' }] }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-tomato-fallback'), 'true');
  assert.equal(r1.headers.get('x-tomato-fallback-from'), 'groq');

  const r2 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}`, 'x-tomato-chaos': 'fail-provider=gemini' },
    body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'Chaos gemini test' }] }),
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-tomato-fallback'), 'true');
  assert.equal(r2.headers.get('x-tomato-fallback-from'), 'gemini');
});

test('Circuit breaker: HALF_OPEN allows only 1 probe and re-opens on failure', async () => {
  const cb = new CircuitBreakerRegistry({ failureThreshold: 2, cooldownMs: 40 });
  cb.recordFailure('groq');
  cb.recordFailure('groq');
  assert.equal(cb.getStatus('groq').state, CB_STATE.OPEN);

  await new Promise((r) => setTimeout(r, 55));
  assert.equal(cb.canRequest('groq'), true); // 1st probe allowed
  assert.equal(cb.canRequest('groq'), false); // concurrent 2nd probe blocked

  cb.recordFailure('groq'); // probe failed -> re-open
  assert.equal(cb.getStatus('groq').state, CB_STATE.OPEN);

  cb.reset('groq');
  assert.equal(cb.canRequest('groq'), true);
});

// ─── BUDGETS & RATE LIMITS (M3) ───────────────────────────────────────────────
test('Rate limiter: decrements remaining count and supplies retryAfterSec', () => {
  const rl = new SlidingWindowRateLimiter(60_000);
  const a = rl.check('k1', 2);
  assert.equal(a.allowed, true);
  assert.equal(a.remaining, 1);

  const b = rl.check('k1', 2);
  assert.equal(b.allowed, true);
  assert.equal(b.remaining, 0);

  const c = rl.check('k1', 2);
  assert.equal(c.allowed, false);
  assert.ok(c.retryAfterSec >= 1);
});

test('Budget guard: blocks both INR and token budget exhaustion', () => {
  assert.equal(checkTeamBudget({ budget_inr: 10, spend_inr: 10, token_budget: 1000, tokens_used: 0 }).code, 'budget_exceeded');
  assert.equal(checkTeamBudget({ budget_inr: 10, spend_inr: 1, token_budget: 1000, tokens_used: 1000 }).code, 'token_budget_exceeded');
  assert.equal(checkTeamBudget({ budget_inr: 10, spend_inr: 1, token_budget: 1000, tokens_used: 500 }).allowed, true);
});

test('HTTP 429 includes retry-after and x-ratelimit-* headers', async () => {
  const { api_key } = await createTeam({ rpm: 1 });
  await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'first' }] }),
  });
  const blocked = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'second' }] }),
  });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  assert.equal(blocked.headers.get('x-ratelimit-remaining'), '0');
});

// ─── SEMANTIC CACHE (M4) ──────────────────────────────────────────────────────
test('Semantic cache: embeddings produce high cosine similarity for identical/synonym text', () => {
  const v1 = computeEmbedding('What is the refund policy for damaged pizza?');
  const v2 = computeEmbedding('What is the reimbursement rule for crushed pizza?');
  const v3 = computeEmbedding('How do I reset my Wi-Fi router firmware?');
  assert.ok(cosineSimilarity(v1, v2) > cosineSimilarity(v1, v3));
});

test('Semantic cache: entity extractor isolates different order IDs', () => {
  assert.notEqual(extractCriticalEntities('status of ORD-1001'), extractCriticalEntities('status of ORD-1002'));
  assert.equal(extractCriticalEntities('refund for pizza'), extractCriticalEntities('refund for pizza'));
});

test('Semantic cache: respects TTL expiration, temperature bypass, and tools bypass', async () => {
  const cache = new SemanticCache();
  assert.equal(cache.isCacheable({ temperature: 0.9 }), false);
  assert.equal(cache.isCacheable({ temperature: 0.1 }), true);
  assert.equal(cache.isCacheable({ tools: [{ type: 'function' }] }), false);
  assert.equal(cache.isCacheable({ headers: { 'x-tomato-cache': 'bypass' } }), false);

  cache.set({
    teamId: 't1',
    messages: [{ role: 'user', content: 'Explain refund policy' }],
    modelRequested: 'auto',
    response: { choices: [{ message: { content: 'ok' } }] },
    modelServed: 'gpt-4o-mini',
    provider: 'openai',
    ttlMs: 30,
  });
  assert.ok(cache.lookup({ teamId: 't1', messages: [{ role: 'user', content: 'Explain refund policy' }], modelRequested: 'auto' }));

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(cache.lookup({ teamId: 't1', messages: [{ role: 'user', content: 'Explain refund policy' }], modelRequested: 'auto' }), null);
  assert.ok(cache.getMetrics().evictions >= 1);
});

// ─── GUARDRAILS (M5 + HINDI BONUS) ────────────────────────────────────────────
test('Guardrails: Aadhaar Verhoeff checksum validates known digits', () => {
  assert.equal(isValidAadhaarChecksum('123456789012'), false); // starts with 1
  assert.equal(isValidAadhaarChecksum('234567890123'), false); // bad checksum
  assert.equal(isValidAadhaarChecksum('999999990019'), true);  // valid Verhoeff test vector
});

test('Guardrails: redacts Indian phone, email, PAN, Aadhaar, and Hindi Devanagari PII', () => {
  const cases = [
    '+91 98765 43210',
    'ops.lead@tomato.co.in',
    'BNZAA2318J',
    '9999 9999 0019',
    'मेरा फ़ोन नंबर ९८७६५४३२१० है',
    'मेरा आधार नंबर २३४५ ६७८९ ०१२३ है',
    'मेरा पैन नंबर ABCDE1234F है',
  ];
  for (const sample of cases) {
    const r = redactPII(sample);
    assert.ok(r.count >= 1, `Expected PII redaction for: ${sample}`);
    assert.ok(r.text.includes('[REDACTED_'), `Expected redaction marker for: ${sample}`);
  }
});

test('Guardrails: blocked topics check is case-insensitive', () => {
  assert.equal(checkBlockedTopics([{ role: 'user', content: 'Share INTERNAL PASSWORDS' }], ['internal passwords']).blocked, true);
  assert.equal(checkBlockedTopics([{ role: 'user', content: 'Order status please' }], ['internal passwords']).blocked, false);
});

test('Guardrails: JSON-schema validator catches type, required, enum, min/max & array errors', () => {
  const schema = {
    type: 'object',
    required: ['decision', 'score', 'tags'],
    properties: {
      decision: { type: 'string', enum: ['approve', 'deny'] },
      score: { type: 'number', minimum: 0, maximum: 10 },
      tags: { type: 'array', items: { type: 'string' } },
    },
  };
  assert.equal(validateJsonSchema('{"decision":"approve","score":8,"tags":["ok"]}', schema).valid, true);
  assert.equal(validateJsonSchema('{"decision":"maybe","score":15,"tags":[123]}', schema).valid, false);
  assert.equal(validateJsonSchema('not json at all', schema).valid, false);
  assert.equal(validateJsonSchema('```json\n{"decision":"deny","score":2,"tags":[]}\n```', schema).valid, true);
});

// ─── CONTROL PLANE & PROMPTS (M6) ─────────────────────────────────────────────
test('Control plane: create prompt v3, substitute variables, promote live, and list runs', async () => {
  assert.equal(renderPromptTemplate('Order {{id}} for ₹{{amt}}', { id: 'ORD-7', amt: 250 }), 'Order ORD-7 for ₹250');

  const cRes = await fetch(`${baseUrl}/api/prompts`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: 'delivery_eta', template: 'ETA for {{order_id}} is {{mins}} mins.' }),
  });
  assert.equal(cRes.status, 201);
  const created = await cRes.json();
  assert.deepEqual(created.variables, ['order_id', 'mins']);

  const pRes = await fetch(`${baseUrl}/api/prompts/${created.id}/promote`, { method: 'POST', headers: adminHeaders });
  assert.equal(pRes.status, 200);
  assert.equal((await pRes.json()).promoted.id, created.id);
});

test('Control plane: PATCH team policy/budget and issue secondary API key', async () => {
  const { team_id } = await createTeam({ policy: 'cheapest', rpm: 50, budget_inr: 100 });
  const patch = await fetch(`${baseUrl}/api/teams/${team_id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ policy: 'best_quality', rpm: 300, budget_inr: 999 }),
  });
  assert.equal(patch.status, 200);
  const patched = (await patch.json()).team;
  assert.equal(patched.policy, 'best_quality');
  assert.equal(patched.rpm, 300);
  assert.equal(patched.budget_inr, 999);

  const keyRes = await fetch(`${baseUrl}/api/teams/${team_id}/keys`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ label: 'ci-runner' }),
  });
  assert.equal(keyRes.status, 201);
  assert.ok((await keyRes.json()).api_key.startsWith('tm_'));
});

// ─── OBSERVABILITY & METRICS (M7) ─────────────────────────────────────────────
test('Observability: /api/metrics and filtered /api/traces return valid real telemetry', async () => {
  app.tracePipeline.flush(true);
  const mRes = await fetch(`${baseUrl}/api/metrics`, { headers: adminHeaders });
  assert.equal(mRes.status, 200);
  const m = await mRes.json();
  assert.ok(m.summary.total_requests >= 6);
  assert.ok(Array.isArray(m.spend_by_team));

  const tRes = await fetch(`${baseUrl}/api/traces?team_id=team_fraud&limit=10`, { headers: adminHeaders });
  assert.equal(tRes.status, 200);
  const tData = await tRes.json();
  assert.ok(tData.traces.every((tr) => tr.team_id === 'team_fraud'));
});

// ─── REFERENCE AGENT EDGE CASES (M8) ──────────────────────────────────────────
test('Refund Agent: approves late ORD-1003 and does NOT auto-refund buyer-remorse ORD-1002', async () => {
  const late = await runRefundAgent({
    gatewayUrl: baseUrl,
    apiKey: 'tm_demo_support_key_001',
    userMessage: 'My order ORD-1003 arrived 55 minutes late!',
    ordersDbPath: ':memory:',
  });
  assert.equal(late.tool_results[0].result.refund_action, 'issued_instant_refund');

  const remorse = await runRefundAgent({
    gatewayUrl: baseUrl,
    apiKey: 'tm_demo_support_key_001',
    userMessage: 'Order ORD-1002 I changed my mind after delivery',
    ordersDbPath: ':memory:',
  });
  assert.equal(remorse.tool_results[0].result.refund_action, undefined);
});
