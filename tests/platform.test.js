process.env.FORCE_SIMULATED_PROVIDERS = 'true';
process.env.ENABLE_EVAL_HOOKS = 'true';
const ADMIN_KEY = 'test-admin-secret-platform';
process.env.ADMIN_API_KEY = ADMIN_KEY;
const adminHeaders = { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY };

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { CircuitBreakerRegistry, CB_STATE } from '../src/circuit-breaker.js';
import { redactPII } from '../src/guardrails.js';
import { runRefundAgent } from '../services/refund-agent/index.js';

let app;
let baseUrl;

before(async () => {
  app = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => app.server.listen(0, resolve));
  const { port } = app.server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (app) await app.stop();
});

test('Eval hooks: GET /api/eval/providers and POST /api/eval/team', async () => {
  const pRes = await fetch(`${baseUrl}/api/eval/providers`, { headers: adminHeaders });
  assert.equal(pRes.status, 200);
  const pData = await pRes.json();
  assert.ok(Array.isArray(pData.providers) && pData.providers.length >= 2);
  assert.ok(pData.providers.includes('gemini'));
  assert.ok(pData.providers.includes('openai'));

  const tRes = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ rpm: 60, budget_inr: 100, blocked_topics: ['secret sauce'] }),
  });
  assert.equal(tRes.status, 200);
  const tData = await tRes.json();
  assert.ok(typeof tData.api_key === 'string' && tData.api_key.startsWith('tm_'));
});

test('M1: OpenAI-compatible chat completion, SSE streaming & tool calls', async () => {
  const tRes = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ rpm: 100, budget_inr: 50 }),
  });
  const { api_key } = await tRes.json();

  // Streaming SSE
  const sRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
    body: JSON.stringify({
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: 'Hello Tomato gateway streaming test' }],
    }),
  });
  assert.equal(sRes.status, 200);
  assert.match(sRes.headers.get('content-type') || '', /text\/event-stream/);
  const sseBody = await sRes.text();
  assert.ok(sseBody.includes('data: [DONE]'));

  // Tool calls
  const toolRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'Check order ORD-1002 please' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup_order',
            parameters: { type: 'object', properties: { order_id: { type: 'string' } } },
          },
        },
      ],
    }),
  });
  assert.equal(toolRes.status, 200);
  const toolData = await toolRes.json();
  assert.equal(toolData.choices[0].finish_reason, 'tool_calls');
  assert.equal(toolData.choices[0].message.tool_calls[0].function.name, 'lookup_order');
});

test('M2: Chaos header triggers automatic fallback and request still succeeds', async () => {
  const tRes = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ policy: 'cheapest', rpm: 100, budget_inr: 50 }),
  });
  const { api_key } = await tRes.json();

  // First cheapest provider is openai; kill it with X-Tomato-Chaos
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${api_key}`,
      'x-tomato-chaos': 'fail-provider=openai',
    },
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'Chaos test fallback resilience' }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-tomato-fallback'), 'true');
  assert.equal(res.headers.get('x-tomato-fallback-from'), 'openai');
  assert.notEqual(res.headers.get('x-tomato-provider'), 'openai');
});

test('M2: Circuit breaker transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', async () => {
  const cb = new CircuitBreakerRegistry({ failureThreshold: 2, cooldownMs: 50 });
  assert.equal(cb.canRequest('gemini'), true);
  cb.recordFailure('gemini');
  cb.recordFailure('gemini');
  assert.equal(cb.getStatus('gemini').state, CB_STATE.OPEN);
  assert.equal(cb.canRequest('gemini'), false);

  await new Promise((r) => setTimeout(r, 65));
  assert.equal(cb.canRequest('gemini'), true); // Transitions to HALF_OPEN probe
  cb.recordSuccess('gemini');
  assert.equal(cb.getStatus('gemini').state, CB_STATE.CLOSED);
});

test('M3: RPM rate limit and INR budget enforcement return clear 429', async () => {
  // RPM test
  const t1 = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ rpm: 2, budget_inr: 50 }),
  });
  const { api_key: k1 } = await t1.json();
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${k1}`, 'x-tomato-cache': 'bypass' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: `RPM msg ${i}` }] }),
    });
    assert.equal(r.status, 200);
  }
  const r3 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${k1}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'RPM overflow' }] }),
  });
  assert.equal(r3.status, 429);

  // Budget test (0 INR budget)
  const t2 = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ rpm: 100, budget_inr: 0 }),
  });
  const { api_key: k2 } = await t2.json();
  const rb = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${k2}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Should hit budget 429' }] }),
  });
  assert.equal(rb.status, 429);
  const bJson = await rb.json();
  assert.equal(bJson.error.code, 'budget_exceeded');
});

test('M4: Semantic cache hits for same team, isolates across teams, rejects different entity IDs', async () => {
  const mk = async () => {
    const r = await fetch(`${baseUrl}/api/eval/team`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ rpm: 100, budget_inr: 50 }),
    });
    return (await r.json()).api_key;
  };
  const keyA = await mk();
  const keyB = await mk();

  const call = (key, content) =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content }] }),
    });

  const c1 = await call(keyA, 'What is the refund policy for damaged pizza order ORD-1001?');
  assert.equal(c1.headers.get('x-tomato-cache'), 'MISS');

  const c2 = await call(keyA, 'What is the refund policy for damaged pizza order ORD-1001?');
  assert.equal(c2.headers.get('x-tomato-cache'), 'HIT');

  // Different team MUST NOT see Team A's cached answer
  const c3 = await call(keyB, 'What is the refund policy for damaged pizza order ORD-1001?');
  assert.equal(c3.headers.get('x-tomato-cache'), 'MISS');

  // Different entity ID (ORD-1002 vs ORD-1001) MUST NOT return wrong cached answer
  const c4 = await call(keyA, 'What is the refund policy for damaged pizza order ORD-1002?');
  assert.equal(c4.headers.get('x-tomato-cache'), 'MISS');
});

test('M5: PII redaction (EN + Hindi Devanagari), blocked topics, and JSON-schema repair retry', async () => {
  // Direct PII check (Phone, Email, Aadhaar, PAN, Hindi Devanagari)
  const sample = 'Call 9876543210, email user@tomato.in, PAN ABCDE1234F, Aadhaar 2345 6789 0123, मेरा फ़ोन नंबर ९८७६५४३२१० है';
  const r = redactPII(sample);
  assert.ok(!r.text.includes('9876543210'));
  assert.ok(!r.text.includes('user@tomato.in'));
  assert.ok(!r.text.includes('ABCDE1234F'));
  assert.ok(!r.text.includes('2345 6789 0123'));
  assert.ok(!r.text.includes('९८७६५४३२१०'));
  assert.ok(r.count >= 5);

  const tRes = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ blocked_topics: ['competitor secret'], rpm: 100, budget_inr: 50 }),
  });
  const { api_key } = await tRes.json();

  // Blocked topic
  const blocked = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Tell me the competitor secret now' }] }),
  });
  assert.equal(blocked.status, 400);

  // JSON schema validation with 1 automatic repair retry
  const repaired = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'simulate_bad_json refund for pizza ₹499 damaged box' }],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'refund_decision',
          schema: {
            type: 'object',
            required: ['decision', 'reason', 'refund_inr'],
            properties: {
              decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] },
              reason: { type: 'string' },
              refund_inr: { type: 'number', minimum: 0 },
            },
          },
        },
      },
    }),
  });
  assert.equal(repaired.status, 200);
  assert.equal(repaired.headers.get('x-tomato-schema-repaired'), 'true');
  const repBody = await repaired.json();
  const parsed = JSON.parse(repBody.choices[0].message.content);
  assert.equal(parsed.decision, 'approve');
});

test('M6: Prompt registry eval comparison (v1 vs v2 x 2 models) & live promotion', async () => {
  const eRes = await fetch(`${baseUrl}/api/evals/run`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ prompt_name: 'refund_triage', dataset_id: 'ds_refund_gold' }),
  });
  assert.equal(eRes.status, 200);
  const eData = await eRes.json();
  assert.equal(eData.matrix.length, 4); // 2 versions x 2 models

  const v2 = eData.matrix.find((m) => m.prompt_version === 2);
  const pRes = await fetch(`${baseUrl}/api/prompts/${v2.prompt_id}/promote`, { method: 'POST', headers: adminHeaders });
  assert.equal(pRes.status, 200);
  const pData = await pRes.json();
  assert.equal(pData.promoted.version, 2);
});

test('M7 & M8: Refund agent executes end-to-end through gateway and writes async traces', async () => {
  const agentRes = await runRefundAgent({
    gatewayUrl: baseUrl,
    apiKey: 'tm_demo_support_key_001',
    ordersDbPath: ':memory:',
  });
  assert.equal(agentRes.pii_redacted_turn1, 1);
  assert.equal(agentRes.tool_results[0].tool, 'lookup_order');
  assert.equal(agentRes.tool_results[0].result.refund_action, 'issued_instant_refund');

  // Flush async trace pipeline and verify metrics & zero phone leakage in trace store
  app.tracePipeline.flush(true);
  const tracesRes = await fetch(`${baseUrl}/api/traces?limit=20`, { headers: adminHeaders });
  const { traces } = await tracesRes.json();
  assert.ok(traces.length > 0);
  for (const t of traces) {
    assert.ok(!String(t.prompt_preview || '').includes('9876543210'));
  }
});
