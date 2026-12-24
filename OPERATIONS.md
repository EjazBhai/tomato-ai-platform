# Production Operations Runbook

## 1. Deployment Modes
- **Single-container (Render / Railway / Cloud Run / Fly.io):** Use [Dockerfile](./Dockerfile) or Blueprint [render.yaml](./render.yaml) (non-root `USER node`, built-in `HEALTHCHECK` on `/health/ready`).
- **Multi-service Compose:** `docker compose up --build -d` starts `postgres` (`pgvector:pg16`), `redis` (`7-alpine`), `gateway` (`:3000`), `control-plane` (`:3001`), and `trace-worker`. Ports for Postgres & Redis are bound to `127.0.0.1`.
- **TLS Reverse Proxy:** Use [deploy/nginx.conf](./deploy/nginx.conf) (TLS 1.2/1.3, HSTS, unbuffered SSE `proxy_buffering off`, internal-only `/metrics`).

## 2. Security & Auth Model
- **Control Plane (`/api/*`, `/metrics`):** Fail-closed `ADMIN_API_KEY` (constant-time comparison). Missing/empty `ADMIN_API_KEY` returns `401`.
- **Eval Hooks (`ENABLE_EVAL_HOOKS=true`):** Unblocks `POST /api/eval/team` and `GET /api/eval/providers` solely for automated evaluation. Keep `false` in production outside grading.
- **Data Plane (`/v1/*`):** Team virtual API keys stored as SHA-256 hashes only (`raw_key` column dropped via automatic migration in `src/db.js`). Self-service `/v1/team` and `/v1/traces` enforce tenant isolation (`403` on cross-team `?team_id=`).

## 3. Health, Metrics & Incident Inspection
| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /health/live` | Public | Process liveness & uptime |
| `GET /health/ready` | Public | Readiness check (`SELECT 1` DB ping) |
| `GET /health/deep` | Public | DB latency, Redis ping (when configured), RSS/heap memory, trace drops, open circuit breakers |
| `GET /metrics` | Admin key | Prometheus exposition (`tomato_latency_p50_ms`, `p90`, `p95`, `tomato_spend_inr_total`, CB states, queue depth) |
| `GET /api/failures` | Admin key | Raw incident query (4xx/5xx, fallbacks, guardrail blocks, schema repairs) grouped by status & provider |
| `GET /api/shadow-report` | Admin key | Production vs. shadow latency/error comparison & canary recommendation |
| `POST /api/backup` | Admin key | Live JSON state export |

## 4. Backup & Stress Testing
```bash
npm run backup          # Snapshot teams, prompts, datasets w/ retention pruning (default 14)
npm run seed:stress     # Insert 1,000 realistic PII-scrubbed traces (asserts piiLeaks === 0)
npm run loadtest        # 50 concurrent SSE streams SLA check (<50ms p95 overhead)
```

## 5. CI/CD Pipeline (`.github/workflows/ci.yml`)
Every push/PR executes: `npm audit`, full 20,020+ test suite, 50-stream SSE load test gate, `docker compose config`, Docker image build, and (when `STAGING_URL` is configured) live `/health/ready` `200` + unauthenticated `/api/teams` `401` smoke tests.

## 6. Known Limits & 10× Scaling Path
- Embedded **SQLite WAL** is single-writer; swap to live **PostgreSQL + `pgvector` HNSW** (`deploy/postgres-schema.sql`) for multi-replica writes.
- Redis RPM limiting (`src/distributed-store.js`) and Redis Streams trace fan-out (`XADD tomato:traces`) activate automatically when `REDIS_URL` is set; local fallback protects availability during Redis outages.
- Add enterprise SSO/OIDC and managed Vault/KMS when scaling beyond single-operator `ADMIN_API_KEY`.
