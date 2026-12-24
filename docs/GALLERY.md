# 🖼️ Tomato AI Platform — Visual Architecture & How It Works

A visual walkthrough of the problems we solved and how every layer is engineered — all grounded in the actual repository code and verified measurements.

---

## 1. End-to-End LLM Gateway Architecture
All 40 product teams and the Refund Agent call one OpenAI-compatible gateway (`:3000`). The Control Plane (`:3001`), 3D Admin UI, Eval Runner, and MCP Server share the trace store without blocking the request hot path.

![Tomato AI Platform Architecture](./images/01-architecture.jpg)

---

## 2. Circuit Breaker & Automatic Failover (`X-Tomato-Chaos`)
When a provider hits `429`, `5xx`, timeouts, or `X-Tomato-Chaos: fail-provider=<name>`, the gateway fails over automatically. The 3-state breaker (`CLOSED → OPEN → HALF_OPEN`) prevents cascading 3-hour outages.

![Circuit Breaker and Failover Flow](./images/02-circuit-breaker.jpg)

---

## 3. EN & Hindi PII Guardrails Pipeline
Every prompt passes through blocked-topic enforcement, prompt-injection defense, and pre-provider / pre-log PII redaction (Indian `+91` phones, emails, PAN, Verhoeff-validated Aadhaar, and Hindi Devanagari `०-९`), plus JSON-schema validation with 1 automatic repair retry.

![EN and Hindi PII Guardrails Pipeline](./images/03-guardrails.jpg)

---

## 4. Team-Isolated Semantic Cache & Entity-ID Guard
Stops wrong cached answers before they happen: strict `team_id` isolation, full request-parameter scope hash, threshold `τ = 0.94`, and deterministic entity-ID matching (`ORD-1001` ≠ `ORD-1002`).

![Semantic Cache and Entity Guard](./images/04-semantic-cache.jpg)

---

## 5. Verified Metrics & CI/CD Pipeline
Backed by **20,020/20,020** automated tests, **`0.23 ms` p95** gateway overhead (50 concurrent SSE streams at **`733.8 req/s`**), **`0` PII leaks** across 10,000 adversarial traces, and automated GitHub Actions CI + non-root Docker deployment.

![Verified Metrics and CI/CD](./images/05-benchmarks-cicd.jpg)

---

*See also: [README.md](../README.md) · [ARCHITECTURE.md](../ARCHITECTURE.md) · [EVALS_AND_SAFETY.md](../EVALS_AND_SAFETY.md) · [OPERATIONS.md](../OPERATIONS.md)*
