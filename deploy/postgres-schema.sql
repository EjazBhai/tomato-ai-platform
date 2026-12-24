-- Tomato AI Platform — Production Postgres + pgvector HNSW Schema
-- Used when scaling from embedded SQLite WAL to multi-replica Postgres + pgvector.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  policy TEXT NOT NULL DEFAULT 'cheapest',
  rpm INTEGER NOT NULL DEFAULT 120,
  budget_inr NUMERIC(14, 4) NOT NULL DEFAULT 1000.0,
  spend_inr NUMERIC(14, 6) NOT NULL DEFAULT 0.0,
  token_budget BIGINT NOT NULL DEFAULT 5000000,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  blocked_topics JSONB NOT NULL DEFAULT '[]'::jsonb,
  shadow_model TEXT,
  ab_config JSONB,
  cache_threshold REAL NOT NULL DEFAULT 0.94,
  cache_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  key_prefix TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'default',
  rpm_override INTEGER,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS semantic_cache (
  id UUID PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  entities TEXT NOT NULL DEFAULT '',
  embedding vector(192) NOT NULL,
  response_json JSONB NOT NULL,
  model_served TEXT NOT NULL,
  provider TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- HNSW vector index for O(log N) semantic similarity lookup at 10x+ traffic
CREATE INDEX IF NOT EXISTS idx_semantic_cache_hnsw
  ON semantic_cache USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_team_scope
  ON semantic_cache (team_id, scope_key, expires_at);

CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  team_name TEXT,
  model_requested TEXT,
  model_served TEXT,
  provider TEXT,
  route_policy TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0.0,
  latency_ms REAL NOT NULL DEFAULT 0.0,
  gateway_overhead_ms REAL NOT NULL DEFAULT 0.0,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_from TEXT,
  stream BOOLEAN NOT NULL DEFAULT FALSE,
  pii_redacted_count INTEGER NOT NULL DEFAULT 0,
  pii_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  guardrail_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  schema_repaired BOOLEAN NOT NULL DEFAULT FALSE,
  status_code INTEGER NOT NULL DEFAULT 200,
  error TEXT,
  prompt_preview TEXT,
  response_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_traces_team_created ON traces (team_id, created_at DESC);
