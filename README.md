# 🍅 Tomato AI Platform — Enterprise LLM Gateway & Control Plane

An OpenAI-compatible multi-provider LLM gateway, control plane, async trace pipeline, prompt registry, eval runner, refund-resolution agent, and MCP analytics server built for **40 product teams**.

Grounded in research: **RouteLLM** (Ong et al., LMSYS/Berkeley 2024), **FrugalGPT** (Chen et al., Stanford 2023), **GPTCache** (Bang 2023), **MeanCache** (Gill et al. 2024), **Hystrix / Release It!** circuit breaker patterns, and **Envoy AI Gateway / LiteLLM Global Control Plane** split-plane architecture. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full ADR.

---

## Quick Start (Zero External Dependencies)

Requires **Node.js ≥ 22.5** (built with Node 24's native `node:sqlite` WAL database — zero npm install required).

```bash
cd tomato-ai-platform
npm start
```

Open:
- **Admin UI & Observability Dashboard**: `http://localhost:3000/`
- **Data Plane Gateway**: `POST http://localhost:3000/v1/chat/completions`
- **Eval Hooks** (`ENABLE_EVAL_HOOKS=true`):
  - `POST /api/eval/team` → `{ "api_key": "tm_..." }`
  - `GET /api/eval/providers` → `{ "providers": ["gemini", "openai", "anthropic", "groq"] }`

For real upstream LLM APIs, set any of `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, or `GROQ_API_KEY`. When omitted, deterministic simulated providers run with realistic SSE streaming, tool calling, JSON-schema output, and exact token accounting.

For production multi-container deployment with Postgres + `pgvector` + Redis:
```bash
docker compose up --build
```

---

## Commands

| Command | Purpose |
| :--- | :--- |
| `npm start` | Launch unified Data Plane + Control Plane + Admin UI on `:3000` |
| `npm test` | Run full integration test suite (M1–M8 + eval hooks + Hindi PII) |
| `npm run loadtest` | Run **50 concurrent SSE streams** benchmark (G2) |
| `npm run demo:agent` | Run the Tomato Refund-Resolution Agent (M8) via gateway |
| `npm run eval:run` | Compare Prompt `v1` vs `v2` across 2 models (M6) |
| `npm run start:mcp` | Start the MCP Server over stdio JSON-RPC 2.0 (Bonus) |

---

## Measured Load Test Results (G2 — 50 Concurrent SSE Streams)

```json
{
  "concurrency": 50,
  "succeeded": 50,
  "failed": 0,
  "wall_time_ms": 114.01,
  "throughput_rps": 438.6,
  "gateway_overhead_p50_ms": 0.25,
  "gateway_overhead_p95_ms": 0.48,
  "gateway_overhead_p99_ms": 3.1,
  "total_e2e_p50_ms": 88.86,
  "total_e2e_p95_ms": 95.7,
  "sla_under_50ms_p95": true
}
```
> **SLA:** Gateway overhead p95 **< 50 ms** (provider time excluded). **Measured:** **`0.48 ms`** (~100x under budget).

---

## Feature Checklist

- **M1 Gateway API**: OpenAI-compatible `POST /v1/chat/completions`, SSE streaming (`stream: true`), tool calls, per-team virtual API keys.
- **M2 Routing & Resilience**: Policies (`cheapest`, `fastest`, `best_quality`, `auto`), exponential backoff w/ jitter, 3-state circuit breaker (`CLOSED → OPEN → HALF_OPEN`), `X-Tomato-Chaos: fail-provider=<name>` auto-failover.
- **M3 Budgets & Limits**: Per-team ₹ and token budgets, per-key sliding-window RPM limiter, clear `429` JSON errors.
- **M4 Semantic Cache**: Team-isolated, configurable cosine threshold τ (default `0.94`) & TTL, scope keying, and **critical entity ID guard** (`ORD-1001` ≠ `ORD-1002`) so wrong answers are never served.
- **M5 Guardrails**: PII redaction (Phone, Email, Aadhaar w/ Verhoeff checksum, PAN) pre-provider AND pre-log; blocked-topics policy; JSON-schema output validation with **1 automatic repair retry**.
- **M6 Prompt Registry & Evals**: Versioned `{{variable}}` prompts, Golden Refund dataset, comparison runs (`v1` vs `v2` × 2 models on accuracy/latency/₹ cost), zero-deploy live promotion.
- **M7 Observability**: Non-blocking async trace pipeline (`O(1)` enqueue → batched SQLite WAL writes), dashboard with p50/p95 latency, error rate, cache hit rate, fallbacks, PII redactions, and spend by team.
- **M8 Reference Agent**: Refund-resolution agent over mock SQLite orders DB calling LLMs strictly through the gateway with traces recorded.
- **G1 Admin UI**: Dark-mode dashboard for teams, keys, budgets, policies, prompt promotion, evals, traces, and chaos playground.
- **G2 Load Test**: 50 concurrent SSE streams verified (`0.48 ms` p95 gateway overhead).
- **G3 Shadow Traffic**: Non-blocking fire-and-forget shadow mirroring to a candidate model per team.
- **Bonus**: MCP Server (`top_spending_teams`, `get_team_budget_status`, `list_recent_traces`), A/B routing config, **Hindi/Devanagari PII detection** (`फ़ोन`, `आधार`, `पैन`, Devanagari numerals `०-९`).

---

## Walkthrough Q&A Quick Reference

1. **Where does the hot path end?** Immediately after the final HTTP/SSE bytes are flushed to the client. Trace persistence (`tracePipeline.enqueue()`) is an `O(1)` non-blocking memory push drained asynchronously on a timer.
2. **How does the circuit breaker open and close?** After `CB_FAILURE_THRESHOLD` (default `3`) consecutive failures it transitions `CLOSED → OPEN` (short-circuiting traffic to healthy fallback providers). After `CB_COOLDOWN_MS` (default `15s`) it enters `HALF_OPEN` allowing 1 probe request: success resets to `CLOSED`, failure re-opens immediately.
3. **How do you stop the semantic cache from serving a wrong answer?** Strict `team_id` isolation, model/schema scope keying, disabling cache on tool calls & `temperature > 0.5`, high default threshold (`τ = 0.94`), AND a deterministic **critical entity guard** that rejects hits whenever extracted IDs/numbers differ (e.g., `ORD-1001` vs `ORD-1002`).
4. **What breaks first at 10× traffic?** Single-node in-memory rate limits/breakers (move to Redis Lua scripts), brute-force `O(N)` vector scan (move to Qdrant/pgvector HNSW partitioned by `team_id`), and single-writer trace table (move to Kafka/Redis Streams → ClickHouse).
