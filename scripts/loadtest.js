/**
 * G2 Load Test: 50 Concurrent SSE Streams through Tomato AI Platform Gateway
 * Measures gateway overhead p50/p95/p99 (provider time excluded).
 * Usage: node scripts/loadtest.js [http://localhost:3000]
 */

const baseUrl = process.argv[2] || 'http://localhost:3000';
const CONCURRENCY = 50;

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function run() {
  // Create a dedicated high-RPM eval team via the required hook (admin-authenticated)
  const adminKey = process.env.ADMIN_API_KEY || '';
  const tRes = await fetch(`${baseUrl}/api/eval/team`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(adminKey ? { 'x-admin-key': adminKey } : {}),
    },
    body: JSON.stringify({ name: 'LoadTest-50', rpm: 5000, budget_inr: 500 }),
  });
  if (!tRes.ok) {
    throw new Error(`Failed to create LoadTest team: HTTP ${tRes.status} ${await tRes.text()}`);
  }
  const { api_key } = await tRes.json();

  console.log(`🚀 Launching ${CONCURRENCY} concurrent SSE streams against ${baseUrl} ...`);
  const wallStart = performance.now();

  const tasks = Array.from({ length: CONCURRENCY }, async (_, idx) => {
    const start = performance.now();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${api_key}`,
        'x-tomato-cache': 'bypass', // Force uncached full hot-path + provider routing
      },
      body: JSON.stringify({
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: `Load test stream request #${idx}: summarize refund policy.` }],
      }),
    });

    const overheadMs = Number(res.headers.get('x-tomato-overhead-ms') || 0);
    const bodyText = await res.text();
    const totalMs = performance.now() - start;
    const ok = res.status === 200 && bodyText.includes('data: [DONE]');
    return { ok, status: res.status, overheadMs, totalMs };
  });

  const results = await Promise.all(tasks);
  const wallMs = performance.now() - wallStart;
  const successes = results.filter((r) => r.ok).length;
  const overheads = results.map((r) => r.overheadMs).sort((a, b) => a - b);
  const totals = results.map((r) => r.totalMs).sort((a, b) => a - b);

  const report = {
    concurrency: CONCURRENCY,
    succeeded: successes,
    failed: CONCURRENCY - successes,
    wall_time_ms: Number(wallMs.toFixed(2)),
    throughput_rps: Number(((CONCURRENCY / wallMs) * 1000).toFixed(1)),
    gateway_overhead_p50_ms: Number(pct(overheads, 50).toFixed(2)),
    gateway_overhead_p95_ms: Number(pct(overheads, 95).toFixed(2)),
    gateway_overhead_p99_ms: Number(pct(overheads, 99).toFixed(2)),
    total_e2e_p50_ms: Number(pct(totals, 50).toFixed(2)),
    total_e2e_p95_ms: Number(pct(totals, 95).toFixed(2)),
    sla_under_50ms_p95: pct(overheads, 95) < 50,
  };

  console.log('\n📈 Load Test Results (50 Concurrent SSE Streams):');
  console.log(JSON.stringify(report, null, 2));
  if (!report.sla_under_50ms_p95 || report.failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
