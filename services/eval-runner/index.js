/**
 * Eval Runner Service (M6)
 * Runs prompt v1 vs v2 comparison across 2 models (accuracy, avg latency, INR cost).
 * Usage: node services/eval-runner/index.js [http://localhost:3000]
 */

const baseUrl = process.argv[2] || process.env.GATEWAY_URL || 'http://localhost:3000';

async function main() {
  const adminKey = process.env.ADMIN_API_KEY || '';
  const res = await fetch(`${baseUrl}/api/evals/run`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(adminKey ? { 'x-admin-key': adminKey } : {}),
    },
    body: JSON.stringify({
      prompt_name: 'refund_triage',
      dataset_id: 'ds_refund_gold',
      models: ['gpt-4o-mini', 'gemini-2.5-flash'],
    }),
  });
  if (!res.ok) {
    throw new Error(`Eval run failed: HTTP ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  console.log(`\n📊 Eval Run: ${data.id} (${data.prompt_name} on "${data.dataset_name}")\n`);
  console.table(
    data.matrix.map((m) => ({
      Version: `v${m.prompt_version}${m.is_promoted ? ' ★LIVE' : ''}`,
      Model: m.model,
      Provider: m.provider,
      'Accuracy %': m.accuracy_pct,
      'Avg Latency (ms)': m.avg_latency_ms,
      'Total Cost (₹)': m.total_cost_inr,
    }))
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
