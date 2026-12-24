# 🍅 Tomato AI Platform — Enterprise LLM Gateway & Control Plane

An OpenAI-compatible multi-provider LLM gateway, control plane, async trace pipeline, prompt registry, eval runner, refund-resolution agent, and MCP analytics server built for **40 product teams**.

Grounded in research: **RouteLLM** (Ong et al., LMSYS/Berkeley 2024), **FrugalGPT** (Chen et al., Stanford 2023), **GPTCache** (Bang 2023), **MeanCache** (Gill et al. 2024), **Hystrix / Release It!** circuit breaker patterns, and **Envoy AI Gateway / LiteLLM Global Control Plane** split-plane architecture. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full ADR.

---

## Quick Start

Requires **Node.js ≥ 22.5** (zero external npm dependencies; uses native `node:sqlite` WAL mode).

```bash
cd tomato-ai-platform
cp .env.example .env   # set ADMIN_API_KEY and provider keys
npm start
```

### Production / Deployment Environment Variables
- `NODE_ENV=production` — disables demo data seeding & simulated providers by default.
- `ADMIN_API_KEY=<secret>` — **required** for all Control Plane `/api/*` and `/metrics` endpoints (fails closed with `401` if missing/empty). Use `X-Admin-Key`, `Bearer`, or Basic auth.
- `ENABLE_EVAL_HOOKS=true` — exposes automated grader hooks without admin key:
  - `POST /api/eval/team` → `{ "api_key": "tm_..." }`
  - `GET /api/eval/providers` → `{ "providers": ["gemini", "openai", "anthropic", "groq"] }`
  *(Keep `ENABLE_EVAL_HOOKS=false` in production outside evaluations.)*
- Provider keys: `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`.
- `ALLOW_SIMULATED_PROVIDERS=false` — default in production; never silently falls back to simulated responses on provider errors.

For multi-container deployment (Postgres + `pgvector`, Redis, Gateway, Control Plane, Trace Worker):
```bash
docker compose up --build -d
```

---

## Key Endpoints

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `POST /v1/chat/completions` | Team `Bearer` key | OpenAI-compatible chat, genuine upstream SSE streaming, tool calls, `model: "auto"`, `prompt_name` injection, `X-Tomato-Chaos: fail-provider=<name>` |
| `GET /v1/models` | Public | Lists `auto` and supported models |
| `GET /v1/team`, `GET /v1/traces` | Team `Bearer` key | Tenant-isolated self-service team & trace views (`403` on cross-team `?team_id=`) |
| `GET /health`, `/health/live`, `/health/ready` | Public | Kubernetes liveness, readiness (`SELECT 1`), and status probes |
| `GET /metrics` | Admin key | Prometheus exposition metrics |
| `GET /api/metrics`, `/api/insights`, `/api/traces` | Admin key | Dashboard KPIs, live cost-savings & anomaly alerts, cross-team traces |
| `POST /api/teams`, `PATCH /api/teams/:id`, `POST /api/teams/:id/keys` | Admin key | Team & virtual key lifecycle (SHA-256 hashed at rest; raw keys shown once) |
| `GET/POST /api/prompts`, `POST /api/prompts/:id/promote` | Admin key | Versioned prompt registry with atomic promotion (`BEGIN IMMEDIATE` + unique index) |
| `POST /api/evals/run`, `GET /api/evals/runs` | Admin key | Prompt v1 vs v2 × 2 models comparison (JSON/negation-aware scoring, `real`/`simulated` mode tag) |
| `POST /api/cache/invalidate`, `POST /api/circuit-breakers/reset` | Admin key | Operational controls |

---

## Commands

| Command | Purpose |
| :--- | :--- |
| `npm start` | Launch unified Data Plane + Control Plane + Admin UI on `:3000` |
| `npm test` | Run full **20,019-test** suite (`platform`, `comprehensive`, `hardening-p0-p1`, `enterprise`, `stress`, `mega`, `scale-10k`, `scale-20k`) |
| `npm run loadtest` | Run **50 concurrent SSE streams** benchmark (set `ADMIN_API_KEY` if enabled) |
| `npm run demo:agent` | Run the Refund-Resolution Agent (M8) via gateway |
| `npm run eval:run` | Compare Prompt `v1` vs `v2` across 2 models (set `ADMIN_API_KEY`) |
| `npm run start:mcp` | Start the MCP Server over stdio JSON-RPC 2.0 (Bonus) |

---

## Measured Load Test Results (G2 — 50 Concurrent SSE Streams)

```json
{
  "concurrency": 50,
  "succeeded": 50,
  "failed": 0,
  "wall_time_ms": 68.14,
  "throughput_rps": 733.8,
  "gateway_overhead_p50_ms": 0.14,
  "gateway_overhead_p95_ms": 0.23,
  "gateway_overhead_p99_ms": 0.51,
  "total_e2e_p50_ms": 44.36,
  "total_e2e_p95_ms": 58.51,
  "sla_under_50ms_p95": true
}
```
> **SLA:** Gateway overhead p95 **< 50 ms** (provider time excluded). **Measured:** **`0.23 ms`** (~200× under budget).

---

## Hardening & Feature Checklist

- **M1 Gateway API**: OpenAI-compatible `POST /v1/chat/completions`, genuine upstream SSE streaming (`res.body.getReader()`) with disconnect cancellation, tool calls, hashed per-team API keys (no plaintext `raw_key` column; legacy DB migration included).
- **M2 Routing & Resilience**: Policies (`cheapest`, `fastest`, `best_quality`, `auto`), retryable-only exponential backoff w/ jitter, `AbortSignal` timeouts, 3-state circuit breaker (`CLOSED → OPEN → HALF_OPEN`), `X-Tomato-Chaos: fail-provider=<name>` failover.
- **M3 Budgets & Limits**: Concurrent-safe **atomic INR & token budget reservation** (`reserveTeamBudget` / `reconcileTeamBudget` / `releaseTeamBudget`), sliding-window RPM limiter, clear `429` JSON errors.
- **M4 Semantic Cache**: Team-isolated, configurable cosine threshold τ (default `0.94`) & TTL, full scope hash (`model`, `policy`, `response_format`, `temperature`, `max_tokens`, `top_p`, `promptKey`), entity-ID guard (`ORD-1001` ≠ `ORD-1002`), and `POST /api/cache/invalidate`.
- **M5 Guardrails**: PII redaction (Phone, `+91`, Email, Aadhaar w/ Verhoeff checksum, PAN, **Hindi/Devanagari** `०-९`), blocked topics, prompt-injection blocker, tool-call argument sanitization, JSON-schema validation with 1 automatic repair retry.
- **M6 Prompt Registry & Evals**: Versioned `{{variable}}` prompts, atomic promotion, live injection via `prompt_name`, JSON/negation-aware eval scoring, explicit `mode: "real" | "simulated"`.
- **M7 Observability**: Non-blocking async trace pipeline, XSS-safe 3D Admin UI with `X-Admin-Key` unlock bar, `/metrics` (Prometheus), `/api/insights` (savings & anomaly alerts), tenant-scoped `/v1/traces`.
- **M8 Reference Agent**: Refund-resolution agent over mock SQLite orders DB running strictly through the gateway.
- **Security & CI/CD**: Fail-closed `ADMIN_API_KEY`, non-root `Dockerfile` w/ `HEALTHCHECK`, `deploy/nginx.conf` TLS proxy, `deploy/postgres-schema.sql` (`pgvector` HNSW), GitHub Actions CI (`npm test` + load test + `docker build` + `npm audit`).
- **Bonus**: MCP Server (parameterized SQL), A/B routing, Hindi/Devanagari PII detection.

---

## Walkthrough Q&A Quick Reference

1. **Where does the hot path end?** Immediately after the final HTTP/SSE bytes are flushed to the client. Trace persistence (`tracePipeline.enqueue()`) is an `O(1)` non-blocking memory push drained asynchronously on a timer.
2. **How does the circuit breaker open and close?** After `CB_FAILURE_THRESHOLD` (default `3`) consecutive failures it transitions `CLOSED → OPEN` (short-circuiting traffic to healthy fallback providers). After `CB_COOLDOWN_MS` (default `15s`) it enters `HALF_OPEN` allowing 1 probe request: success resets to `CLOSED`, failure re-opens immediately.
3. **How do you stop the semantic cache from serving a wrong answer?** Strict `team_id` isolation, full request-parameter scope hashing, disabling cache on tool calls & `temperature > 0.5`, high threshold (`τ = 0.94`), AND a deterministic **critical entity guard** rejecting hits whenever extracted IDs/numbers differ.
4. **What breaks first at 10× traffic?** Single-node in-memory rate limits/breakers (move to shared Redis via `src/distributed-store.js`), brute-force `O(N)` vector scan (move to `pgvector` HNSW in `deploy/postgres-schema.sql`), and single-writer trace table (move to Redis Streams/Kafka → ClickHouse).
