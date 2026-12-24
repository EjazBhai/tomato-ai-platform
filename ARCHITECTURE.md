# Tomato AI Platform — Architecture Decision Record (ADR-001)

## Context & Problem Statement
Tomato has 40 product teams calling 5 LLM providers directly:
- Unpredictable ₹ spend and no team-level budget/RPM enforcement
- Single-provider outages causing multi-hour downtime (no circuit breaker or failover)
- No prompt versioning or offline/online evaluation before promotion
- Customer PII (phones, emails, Aadhaar, PAN, Hindi/Devanagari PII) leaking to providers and logs
- No observability into latency (p50/p95), error rates, token usage, or fallback rates

## Research-Grounded Architecture Choices

| Concern | Paper / System Grounding | Architectural Decision |
| :--- | :--- | :--- |
| **Control vs. Data Plane Split** | *Envoy AI Gateway*, *LiteLLM Global Control Plane*, *Portkey Hybrid VPC* | Separate ultra-low-latency **Node.js 24 / TypeScript Data Plane** from **Control Plane + Admin UI**. Config changes propagate via versioned snapshot cache / pub-sub (never blocking hot-path requests). |
| **Dynamic Model Routing** | *RouteLLM* (Ong et al., LMSYS/Berkeley, 2024) & *FrugalGPT* (Chen et al., Stanford, 2023) | Multi-policy router (`cheapest`, `fastest`, `best_quality`, `auto`). When `model: "auto"`, complexity estimator + policy weights pick optimal provider/model tier. Supports **shadow traffic** (fire-and-forget async mirror) and **A/B online splits**. |
| **Fault Tolerance & Resilience** | *Hystrix / Release It!* Circuit Breaker pattern & Exponential Backoff w/ Full Jitter (AWS Architecture) | Per-provider 3-state circuit breaker (`CLOSED` → `OPEN` → `HALF_OPEN`) with failure threshold, cooldown window, and single-probe recovery. Automatic failover on `429`, `5xx`, timeouts, and `X-Tomato-Chaos: fail-provider=<name>`. |
| **Semantic Caching** | *GPTCache* (Bang, 2023) & *MeanCache* (Gill et al., 2024) | Team-isolated semantic cache using cosine similarity over normalized embeddings with **configurable threshold τ** (default `0.94` to prevent false hits), **TTL**, **model/policy + temperature + tool-presence keying**, and **PII-safe normalized text**. Never caches non-deterministic/tool-call/high-temperature requests or cross-team entries. |
| **Guardrails & PII Protection** | *Presidio* entity-redaction pipeline + Verhoeff checksum (Aadhaar) | Reversible request-side tokenization/redaction for Phone (IN + intl), Email, Aadhaar (12-digit + Verhoeff validation), PAN (`[A-Z]{5}[0-9]{4}[A-Z]`), and **Hindi/Devanagari** PII patterns (`फ़ोन`, `आधार`, `पैन`, Devanagari digits `०-९`). Pre-provider AND pre-log redaction. Blocked-topics policy + JSON-schema validator with **1 automatic repair retry**. |
| **Async Trace Pipeline** | *OpenTelemetry* non-blocking batch export + *Redis Streams* / Kafka decoupling | **Where the hot path ends:** Immediately after the final SSE chunk / JSON response is flushed to the client. Trace event is enqueued non-blockingly (`O(1)` memory push / `XADD`) to the async trace worker which persists to Postgres/SQLite WAL. |

## Service Topology

```
Clients / 40 Teams / Refund Agent
        │  Authorization: Bearer <virtual_key>
        │  X-Tomato-Chaos: fail-provider=<name>
        ▼
┌──────────────────────────────────────────────────────────┐
│  Data Plane Gateway (port 3000) — Node.js 24 / Fast HTTP │
│  1. Auth & Key Lookup (in-memory hot cache)              │
│  2. Sliding-window RPM limiter + ₹ Budget guard          │
│  3. Pre-flight Guardrails (Blocked topics + PII redact)  │
│  4. Semantic Cache (per-team, τ threshold, TTL, hit%)    │
│  5. Policy Router (cheapest/fastest/best_quality/auto)   │
│  6. Circuit Breaker + Retry/Backoff + Provider Failover  │
│  7. SSE Stream / Tool Calls / JSON Schema Repair Retry   │
│  8. Shadow Traffic (async) + A/B Traffic Splitting       │
└───────────┬──────────────────────────┬───────────────────┘
            │ non-blocking enqueue     │ sync/poll snapshot
            ▼                          ▼
┌───────────────────────┐   ┌──────────────────────────────┐
│ Async Trace Pipeline  │   │ Control Plane & Admin UI     │
│ Queue (Redis Streams  │   │ (port 3001 / same unified    │
│  or bounded in-mem    │   │  control-plane routes)       │
│  async queue)         │   │ - Teams, Keys, Budgets, RPM  │
│ → Trace Store         │   │ - Routing Policies & Prompts │
│   (Postgres / SQLite) │   │ - Eval Runs (v1 vs v2)       │
└───────────────────────┘   │ - Observability Dashboard    │
                            └──────────────┬───────────────┘
                                           │
                    ┌──────────────────────┼──────────────────────┐
                    ▼                      ▼                      ▼
            Eval Runner Worker     Refund Agent (Mock DB)    MCP Server
            (Prompt v1 vs v2       (Tools via Gateway        (Analytics over
             across 2+ models)      only + live traces)       HTTP / stdio)
```

## What Breaks First at 10x Traffic?
1. **Single-node in-memory rate limiter & circuit breaker state** → Migrate to Redis atomic Lua scripts + consistent-hash sticky counters.
2. **Brute-force O(N) semantic cache vector scan** → Swap in **Qdrant** or **pgvector HNSW** index (`ef_search` tuned per SLA) partitioned by `team_id`.
3. **Trace ingestion writes into single SQLite/Postgres table** → Move queue to **Kafka / Redis Streams cluster** and trace sink to **ClickHouse** partitioned by `(day, team_id)` with materialized rollups.
4. **Upstream provider concurrency limits & embedding latency** → Add local ONNX embedding sidecar + per-provider adaptive concurrency limiter (AIMD / Vegas).
