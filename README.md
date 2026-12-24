# 🍅 Tomato AI Platform — Enterprise LLM Gateway & Control Plane

> **One resilient, OpenAI-compatible AI gateway that 40 product teams ship on — eliminating runaway bills, 3-hour outages, untracked prompts, and customer PII leaks.**

[![Tests](https://img.shields.io/badge/tests-20%2C019%20passed-22c55e?style=flat-square)](#verification--benchmarks)
[![Overhead p95](https://img.shields.io/badge/overhead%20p95-0.23%20ms-06b6d4?style=flat-square)](#verification--benchmarks)
[![Throughput](https://img.shields.io/badge/throughput-733.8%20req%2Fs-8b5cf6?style=flat-square)](#verification--benchmarks)
[![Node](https://img.shields.io/badge/Node.js-24%20(zero%20npm%20deps)-f59e0b?style=flat-square)](#quick-start)

---

## 🎯 The Problem We Solved

| Before Tomato AI Platform | After Tomato AI Platform |
| :--- | :--- |
| 40 teams calling LLM providers directly → **unpredictable ₹ bills** | Per-team **atomic INR & token budget reservations** + sliding-window RPM (`429`) |
| Single-provider outage took support down for **3 hours** | **3-state circuit breaker** + retryable-only backoff + **automatic cross-provider failover** (`X-Tomato-Chaos`) |
| **Nobody knows which prompt version is live** | Versioned prompt registry with **atomic zero-deploy promotion** & `v1` vs `v2` evals |
| **Customer phone numbers leaking into logs** | Pre-provider & pre-log PII redaction (Phone, `+91`, Email, PAN, Aadhaar w/ Verhoeff checksum, **Hindi Devanagari `०-९`**) |
| Zero visibility into latency, errors, or spend | Non-blocking **async trace pipeline** + 3D dashboard + Prometheus `/metrics` + `/api/insights` |

---

## 🏗️ End-to-End Architecture

```mermaid
flowchart LR
    C["40 Product Teams / Refund Agent"] -->|"POST /v1/chat/completions<br/>Authorization: Bearer tm_..."| GW["Data Plane Gateway<br/>(Node.js 24, :3000)"]

    subgraph HOT["Hot Path (p95 overhead: 0.23 ms)"]
      direction TB
      A1["1. Auth (SHA-256 hash)<br/>& Input Validation"] --> A2["2. RPM Limiter<br/>(Redis / Local)"]
      A2 --> A3["3. Guardrails<br/>(Topics + Injection + EN/HI PII)"]
      A3 --> A4["4. Semantic Cache<br/>(Team-isolated + Entity Guard)"]
      A4 --> A5["5. Atomic INR/Token<br/>Budget Reservation"]
      A5 --> A6["6. Policy Router + CB<br/>(cheapest/fastest/best/auto)"]
      A6 --> A7["7. Upstream SSE Stream<br/>+ JSON Repair + Reconcile"]
    end

    GW --> HOT
    A7 -->|"OpenAI / Gemini /<br/>Groq / Anthropic"| LLM["Real LLM Providers"]
    A7 -.->|"Non-blocking O(1) push<br/>(Hot path ends here)"| Q["Async Trace Queue"]
    Q --> DB[("SQLite WAL /<br/>Postgres + pgvector")]

    UI["3D Admin UI (:3001)<br/>X-Admin-Key Auth"] --> CP["Control Plane<br/>Teams · Prompts · Evals"]
    CP --> DB
    EVAL["Eval Runner<br/>(v1 vs v2 × 2 models)"] --> CP
    MCP["MCP Server<br/>(stdio JSON-RPC 2.0)"] --> DB
```

### Request Lifecycle & Resilience Flow

```mermaid
sequenceDiagram
    participant App as Team App / Agent
    participant GW as Tomato Gateway
    participant CB as Circuit Breaker
    participant P1 as Primary Provider
    participant P2 as Fallback Provider
    participant Q as Async Trace Queue

    App->>GW: POST /v1/chat/completions (Bearer key, stream: true)
    GW->>GW: Rate Limit → Guardrails (PII Scrub) → Cache Lookup
    GW->>GW: Atomic Reserve Budget (INR + Tokens)
    GW->>CB: Select healthiest provider by policy
    GW->>P1: Stream request (AbortSignal timeout)
    P1--xGW: 429 / 5xx / Timeout / Chaos Hook
    GW->>CB: Record failure (CLOSED → OPEN after threshold)
    GW->>P2: Automatic failover
    P2-->>GW: Incremental SSE chunks
    GW-->>App: Forward SSE chunks + data: [DONE]
    GW->>GW: Reconcile actual tokens & ₹ cost
    GW-)Q: Enqueue redacted trace (non-blocking)
```

---

## 📊 Completion & Production Readiness Scorecard

| Scope | Completion | Summary |
| :--- | :---: | :--- |
| **Tomato AI Hackathon / Evaluation Brief** | **~98%** | All mandatory (`M1–M8`), good-to-have (`G1–G3`), bonus (MCP, A/B, Hindi PII), eval hooks, load test, and `20,019` tests are complete & pushed. Only your live cloud URL remains. |
| **Enterprise 40-Team Production** | **~86–88%** | Security, auth, atomic budgets, upstream SSE, non-root Docker, TLS Nginx config, Prometheus `/metrics`, and CI/CD are built. Remaining ~12–14% listed honestly below. |

### Major Enterprise Chunks Still Leftover (~12–14%)
1. **Live Postgres + `pgvector` Runtime Switch:** Runtime currently executes against embedded **SQLite (WAL)**. The production schema (`deploy/postgres-schema.sql` with `pgvector` HNSW index) is ready, but the DB driver needs to be swapped for multi-replica shared writes.
2. **External Embedding Model + Distributed Cache:** Semantic cache uses fast deterministic local hash embeddings (optional `computeEmbeddingAsync()` hook added for OpenAI embeddings). Multi-pod cache sharing requires Redis/`pgvector` runtime integration.
3. **Trace Store at 10×+ Scale:** Async trace queue is bounded in-memory (`O(1)` push → batched WAL writes). For sustained multi-node scale, move to Redis Streams/Kafka → ClickHouse.
4. **Enterprise Cloud Ops:** SSO/OIDC (beyond `ADMIN_API_KEY`), managed Secrets Manager/Vault, live TLS certificates (config ready in `deploy/nginx.conf`), and automated DB backups.

---

## ✨ Unique Standout Features

- **Critical Entity-ID Guard in Semantic Cache:** Stops false semantic hits (`ORD-1001` ≠ `ORD-1002`) even when embedding similarity exceeds `τ = 0.94`.
- **Hindi / Devanagari PII Detection (Bonus):** Redacts `फ़ोन`, `आधार`, `पैन`, and Devanagari numerals (`०-९`) with exact separate labels (`[REDACTED_PHONE]` vs `[REDACTED_AADHAAR]`).
- **Verhoeff Checksum for Aadhaar:** Distinguishes valid Aadhaar numbers from random 12-digit IDs.
- **Live Cost-Savings & Anomaly Banner (`GET /api/insights`):** Real-time INR savings vs. an all-premium (`claude-3-5-sonnet`) baseline + automatic budget/circuit-breaker alerts.
- **Prometheus Scrape Endpoint (`GET /metrics`):** Ready for Grafana/Datadog dashboards.

---

## 🚀 Quick Start

Requires **Node.js ≥ 22.5** (zero external npm dependencies).

```bash
git clone https://github.com/EjazBhai/tomato-ai-platform.git
cd tomato-ai-platform
cp .env.example .env   # set ADMIN_API_KEY and provider keys
npm start
```

- **Gateway API:** `POST http://localhost:3000/v1/chat/completions`
- **3D Admin UI:** `http://localhost:3000/` *(click **Unlock** and enter `ADMIN_API_KEY`)*
- **Docker Compose (5 services + healthchecks):**
  ```bash
  docker compose up --build -d
  ```

### Required Environment Variables
| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` disables demo seeding & simulated providers | `development` |
| `ADMIN_API_KEY` | **Required** for `/api/*` and `/metrics` (fails closed with `401`) | *(empty → locked)* |
| `ENABLE_EVAL_HOOKS` | Enables unauthenticated `POST /api/eval/team` & `GET /api/eval/providers` | `false` |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Real upstream LLM provider keys | *(empty)* |
| `GEMINI_MODEL`, `GROQ_MODEL` | Upstream model ID overrides (Groq defaults to `llama-3.3-70b-versatile`) | catalog defaults |
| `REDIS_URL` | Enables Redis-backed RPM limiting (`src/distributed-store.js`) | *(local fallback)* |

---

## 📈 Verification & Benchmarks

### Automated Tests: **20,019 / 20,019 Passed** (`6.04s`)
```bash
npm test
```
Covers: OpenAI compat, SSE streaming & cancellation, chaos failover, circuit breaker transitions, atomic concurrent budgets, RPM `429`s, semantic cache isolation & entity guards, EN/Hindi PII redaction, prompt injection, tool sanitization, JSON-schema repair, atomic prompt promotion, eval scoring, admin auth (fail-closed), tenant isolation, legacy `raw_key` migration, health probes, Prometheus `/metrics`, and Refund Agent.

### G2 Load Test: **50 Concurrent SSE Streams** (`npm run loadtest`)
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

## 🎤 Walkthrough Q&A Cheat Sheet

1. **Where does the hot path end?** Immediately after the final HTTP/SSE bytes are flushed to the client. Trace logging is a non-blocking `O(1)` push drained asynchronously in the background.
2. **How does the circuit breaker open and close?** After `CB_FAILURE_THRESHOLD` (`3`) consecutive failures → `OPEN` (traffic fails over automatically). After `CB_COOLDOWN_MS` (`15s`) → `HALF_OPEN` (1 probe request): success resets to `CLOSED`, failure re-opens immediately.
3. **How do you stop the semantic cache from serving a wrong answer?** Strict `team_id` isolation, full request-parameter scope hash (`model`, `policy`, `response_format`, `temperature`, `max_tokens`, `top_p`, `promptKey`), disabled on tool calls & `temperature > 0.5`, threshold `τ = 0.94`, **plus** the deterministic critical entity guard (`ORD-1001` ≠ `ORD-1002`).
4. **What breaks first at 10× traffic?** Single-node in-memory state (move to shared Redis/Postgres), `O(N)` vector scan (move to `pgvector` HNSW in `deploy/postgres-schema.sql`), and single-writer SQLite traces (move to Redis Streams/Kafka → ClickHouse).

---

*Built with Node.js 24, SQLite WAL, Docker, Nginx, Postgres/pgvector schema, Redis RESP2 adapter, and GitHub Actions CI/CD. Research grounding: RouteLLM (LMSYS/Berkeley 2024), FrugalGPT (Stanford 2023), GPTCache (2023), MeanCache (2024).*

## 📚 Documentation Index
- [docs/GALLERY.md](./docs/GALLERY.md) — **5 Visual Architecture, Guardrails, Cache & Benchmark Diagrams**
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Research-grounded ADR & 10× scaling analysis
- [EVALS_AND_SAFETY.md](./EVALS_AND_SAFETY.md) — AI/ML routing, semantic cache safety, eval scoring & EN/Hindi guardrails
- [OPERATIONS.md](./OPERATIONS.md) — Production runbook, health/metrics endpoints, backups & CI/CD
- [LICENSE](./LICENSE) — MIT License (Copyright © 2026 EjazBhai)

![Tomato AI Platform Architecture](./docs/images/01-architecture.jpg)
