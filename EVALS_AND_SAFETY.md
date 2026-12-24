# AI/ML Evaluation, Safety & Guardrails Methodology

This document summarizes the **implemented** ML routing, semantic caching, evaluation, and safety mechanisms in the Tomato AI Platform. Every claim below maps directly to code and passing tests.

## 1. Intelligent Model Routing (`src/router.js`)
Grounded in **RouteLLM** (Ong et al., 2024) and **FrugalGPT** (Chen et al., 2023):
- **`model: "auto"`** runs `estimateQueryComplexity(messages, tools)`:
  - `low` (short queries, no tools) → `cheapest` tier (`gpt-4o-mini`)
  - `medium` (`>250` chars or tool calls) → `fastest` tier (`llama-3.3-70b` / Groq)
  - `high` (`>900` chars or reasoning/legal/architecture keywords) → `best_quality` tier (`claude-3-5-sonnet`)
- **A/B Routing:** Weighted online traffic splits (`team.ab_config.variants`) record `ab_variant` per trace for online comparison.
- **Shadow Traffic Comparison (`G3`):** Fire-and-forget shadow requests mirror live traffic to `team.shadow_model` without blocking clients or billing team budgets. `GET /api/shadow-report` compares production vs. shadow `p50`/`p90`/`p95` latency and error rate and emits a promotion recommendation (`collect_more_shadow_samples` | `candidate_ready_for_canary` | `keep_current_production`).

## 2. Semantic Caching & False-Hit Prevention (`src/semantic-cache.js`)
Grounded in **GPTCache** (2023) and **MeanCache** (2024):
- Normalized 192-dim L2 embeddings (word unigrams + bigrams + char trigrams + domain synonyms), with optional OpenAI `text-embedding-3-small` hook (`computeEmbeddingAsync()` when `EMBEDDING_PROVIDER=openai`).
- **5 layers preventing wrong cached answers:**
  1. Strict `team_id` isolation (zero cross-team cache reads).
  2. Full scope key hashing (`model`, `policy`, `response_format`, `temperature`, `max_tokens`, `top_p`, `promptKey`).
  3. High default cosine similarity threshold (`τ = 0.94`, configurable per team).
  4. **Critical Entity-ID Guard:** Rejects hits whenever extracted IDs/numbers differ (e.g., `ORD-1001` ≠ `ORD-1002`), even if similarity `> τ`.
  5. Bypasses tool-call responses, `temperature > 0.5`, and `X-Tomato-Chaos` requests.

## 3. Prompt Registry & Evaluation Harness (`src/control-plane.js`, `services/eval-runner/`)
- **Atomic Zero-Deploy Promotion:** `promotePromptVersion()` uses `BEGIN IMMEDIATE` + partial unique index `idx_prompts_one_promoted` so exactly one version per prompt name is live at any moment.
- **Live Inference Injection:** Requests passing `prompt_name` (or `X-Tomato-Prompt`) render the currently promoted version's `{{variables}}` into the system message.
- **Structured Eval Scoring (`scoreEvalOutput()`):** Parses JSON `decision` fields first, then negation-aware semantic regex matching (avoids naive substring false positives). Each matrix entry explicitly reports `mode: "real" | "simulated"`.

## 4. Safety & Guardrails Pipeline (`src/guardrails.js`)
| Layer | Coverage | Action |
| :--- | :--- | :--- |
| **PII Redaction (Pre-Provider & Pre-Log)** | Indian/intl phone (`+91`, spaces, hyphens), email, PAN (`[A-Z]{5}[0-9]{4}[A-Z]`), Aadhaar (12-digit + **Verhoeff checksum**), **Hindi/Devanagari** (`फ़ोन`, `आधार`, `पैन`, numerals `०-९`) | Masks before upstream call, tool arguments, and trace storage |
| **Blocked Topics** | Case-insensitive per-team topic list | `400 blocked_topic` |
| **Prompt Injection** | Instruction override / system prompt reveal / guardrail bypass patterns | `400 prompt_injection_detected` |
| **JSON-Schema Validation** | `type`, `required`, `properties`, `enum`, `minimum`, `maximum`, `items` (strips markdown fences) | **1 automatic repair retry** (PII-scrubbed & re-validated) |

## 5. Verification Summary
- Automated test suite (`npm test`): **20,020+ passing, 0 failed**.
- 1,000-trace stress seeder (`scripts/seed-stress.js`): verified **`piiLeaks: 0`** across `1,250` redacted PII entities.
- 50-stream concurrent SSE load test (`npm run loadtest`): **`733.8 req/s`**, **`0.23 ms` p95 gateway overhead**.
