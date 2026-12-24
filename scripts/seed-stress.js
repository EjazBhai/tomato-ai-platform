import crypto from 'node:crypto';
import { getDb, listTeams, recordTeamUsage } from '../src/db.js';
import { redactPII } from '../src/guardrails.js';

/**
 * Stress-Test Data Seeder (inserts N realistic PII-scrubbed traces including failures,
 * fallbacks, 429s, 502s, cache hits, guardrail blocks, and schema repairs).
 * Usage: node scripts/seed-stress.js [count=1000]
 */
const COUNT = Math.max(10, Math.min(10_000, Number(process.argv[2] || 1000)));
const db = getDb();
const teams = listTeams(db);
if (teams.length === 0) {
  console.error('No teams found. Start the server once or set SEED_DEMO_DATA=true.');
  process.exit(1);
}

const providers = [
  { name: 'gemini', model: 'gemini-2.5-flash', baseCost: 0.018 },
  { name: 'openai', model: 'gpt-4o-mini', baseCost: 0.009 },
  { name: 'groq', model: 'llama-3.3-70b', baseCost: 0.014 },
  { name: 'anthropic', model: 'claude-3-5-sonnet', baseCost: 0.28 },
];

const rawPiiSamples = [
  'Order ORD-1001 issue. Phone 9876543210, email user@tomato.in',
  'मेरा फ़ोन नंबर ९८७६५४३२१० है और आधार नंबर 2345 6789 0123 है',
  'PAN ABCDE1234F refund check for delayed biryani',
  'Need status of order ORD-1003 delivered late',
];

const stmt = db.prepare(`
  INSERT INTO traces (
    id, request_id, team_id, team_name, model_requested, model_served, provider, route_policy,
    prompt_tokens, completion_tokens, total_tokens, cost_inr, latency_ms, gateway_overhead_ms,
    cache_hit, fallback_used, fallback_from, stream, pii_redacted_count, pii_types,
    guardrail_blocked, schema_repaired, status_code, error, prompt_preview, response_preview, created_at
  ) VALUES (?, ?, ?, ?, 'auto', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

let leaks = 0;
let failures = 0;
let fallbacks = 0;
let cacheHits = 0;
let piiTotal = 0;
const now = Date.now();

db.exec('BEGIN');
for (let i = 0; i < COUNT; i++) {
  const team = teams[i % teams.length];
  const prov = providers[i % providers.length];
  const r = i % 100;
  const isCache = r < 22;
  const isFallback = !isCache && r >= 22 && r < 30;
  const is429 = r >= 92 && r < 96;
  const is502 = r >= 96 && r < 98;
  const isBlocked = r >= 98;
  const isRepaired = r >= 30 && r < 34;

  const statusCode = is429 ? 429 : is502 ? 502 : isBlocked ? 400 : 200;
  const rawSample = rawPiiSamples[i % rawPiiSamples.length];
  const redacted = redactPII(rawSample);
  if (/9876543210|user@tomato\.in|ABCDE1234F|2345 6789 0123|९८७६५४३२१०/.test(redacted.text)) leaks += 1;

  const pt = 120 + (i % 380);
  const ct = statusCode >= 400 ? 0 : 60 + (i % 220);
  const cost = isCache || statusCode >= 400 ? 0 : Number((prov.baseCost * (0.6 + (i % 10) * 0.1)).toFixed(5));
  const lat = isCache ? Number((1 + (i % 4) * 0.5).toFixed(2)) : Number((12 + (i % 95) + (isFallback ? 25 : 0)).toFixed(2));
  const oh = Number((0.15 + (i % 12) * 0.08).toFixed(2));
  const err = is429 ? 'Rate limit exceeded' : is502 ? 'Upstream provider timeout' : isBlocked ? 'Blocked topic detected' : null;
  const created = new Date(now - (COUNT - i) * 60_000).toISOString();

  stmt.run(
    `tr_stress_${crypto.randomBytes(5).toString('hex')}`,
    `req_stress_${i}`,
    team.id,
    team.name,
    prov.model,
    prov.name,
    team.policy,
    pt,
    ct,
    pt + ct,
    cost,
    lat,
    oh,
    isCache ? 1 : 0,
    isFallback ? 1 : 0,
    isFallback ? 'gemini' : null,
    i % 3 === 0 ? 1 : 0,
    redacted.count,
    JSON.stringify(redacted.types),
    isBlocked ? 1 : 0,
    isRepaired ? 1 : 0,
    statusCode,
    err,
    redacted.text,
    statusCode >= 400 ? '' : 'Processed via Tomato Gateway',
    created
  );
  if (cost > 0) recordTeamUsage(db, team.id, cost, pt + ct);
  if (statusCode >= 400) failures += 1;
  if (isFallback) fallbacks += 1;
  if (isCache) cacheHits += 1;
  piiTotal += redacted.count;
}
db.exec('COMMIT');

console.log(JSON.stringify({ seeded: COUNT, failures, fallbacks, cacheHits, piiRedacted: piiTotal, piiLeaks: leaks }, null, 2));
if (leaks > 0) process.exit(1);
