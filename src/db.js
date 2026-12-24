import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

let _db = null;

export function getDb(customPath) {
  if (_db && !customPath) return _db;
  const dbPath = customPath || config.dbPath;
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  if (!customPath) _db = db;
  return db;
}

export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      policy TEXT NOT NULL DEFAULT 'cheapest',
      rpm INTEGER NOT NULL DEFAULT 120,
      budget_inr REAL NOT NULL DEFAULT 1000.0,
      spend_inr REAL NOT NULL DEFAULT 0.0,
      token_budget INTEGER NOT NULL DEFAULT 5000000,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      blocked_topics TEXT NOT NULL DEFAULT '[]',
      shadow_model TEXT,
      ab_config TEXT,
      cache_threshold REAL NOT NULL DEFAULT 0.94,
      cache_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      key_hash TEXT PRIMARY KEY,
      key_prefix TEXT NOT NULL,
      raw_key TEXT,
      team_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT 'default',
      rpm_override INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
    );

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
      cost_inr REAL NOT NULL DEFAULT 0.0,
      latency_ms REAL NOT NULL DEFAULT 0.0,
      gateway_overhead_ms REAL NOT NULL DEFAULT 0.0,
      cache_hit INTEGER NOT NULL DEFAULT 0,
      fallback_used INTEGER NOT NULL DEFAULT 0,
      fallback_from TEXT,
      stream INTEGER NOT NULL DEFAULT 0,
      pii_redacted_count INTEGER NOT NULL DEFAULT 0,
      pii_types TEXT NOT NULL DEFAULT '[]',
      guardrail_blocked INTEGER NOT NULL DEFAULT 0,
      schema_repaired INTEGER NOT NULL DEFAULT 0,
      shadow_model TEXT,
      shadow_latency_ms REAL,
      ab_variant TEXT,
      status_code INTEGER NOT NULL DEFAULT 200,
      error TEXT,
      prompt_preview TEXT,
      response_preview TEXT,
      tool_calls_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_traces_team_created ON traces(team_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_traces_created ON traces(created_at DESC);

    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      template TEXT NOT NULL,
      variables TEXT NOT NULL DEFAULT '[]',
      is_promoted INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'platform',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(name, version)
    );

    CREATE TABLE IF NOT EXISTS eval_datasets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cases_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY,
      prompt_name TEXT NOT NULL,
      dataset_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cache_entries (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      cache_key_scope TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      embedding_json TEXT NOT NULL,
      response_json TEXT NOT NULL,
      model_served TEXT NOT NULL,
      provider TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  seedDefaults(db);
}

export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export function generateApiKey(prefix = 'tm') {
  return `${prefix}_${crypto.randomBytes(20).toString('hex')}`;
}

export function createTeamWithKey(db, opts = {}) {
  const now = new Date().toISOString();
  const id = opts.id || `team_${crypto.randomBytes(6).toString('hex')}`;
  const name = opts.name || `Team ${id.slice(-4)}`;
  const policy = opts.policy || 'cheapest';
  const rpm = Number.isFinite(Number(opts.rpm)) ? Number(opts.rpm) : 120;
  const budgetInr = Number.isFinite(Number(opts.budget_inr)) ? Number(opts.budget_inr) : 1000.0;
  const tokenBudget = Number.isFinite(Number(opts.token_budget)) ? Number(opts.token_budget) : 5_000_000;
  const blockedTopics = Array.isArray(opts.blocked_topics) ? opts.blocked_topics : [];
  const rawKey = opts.api_key || generateApiKey('tm');
  const keyHash = hashApiKey(rawKey);
  const keyPrefix = rawKey.slice(0, 10) + '...';
  const shadowModel = opts.shadow_model || null;
  const abConfig = opts.ab_config ? JSON.stringify(opts.ab_config) : null;
  const cacheThreshold = Number.isFinite(Number(opts.cache_threshold)) ? Number(opts.cache_threshold) : config.cacheThreshold;
  const cacheTtl = Number.isFinite(Number(opts.cache_ttl_seconds)) ? Number(opts.cache_ttl_seconds) : Math.round(config.cacheTtlMs / 1000);

  db.prepare(`
    INSERT INTO teams (id, name, policy, rpm, budget_inr, spend_inr, token_budget, tokens_used, blocked_topics, shadow_model, ab_config, cache_threshold, cache_ttl_seconds, created_at)
    VALUES (?, ?, ?, ?, ?, 0.0, ?, 0, ?, ?, ?, ?, ?, ?)
  `).run(id, name, policy, rpm, budgetInr, tokenBudget, JSON.stringify(blockedTopics), shadowModel, abConfig, cacheThreshold, cacheTtl, now);

  db.prepare(`
    INSERT INTO api_keys (key_hash, key_prefix, raw_key, team_id, label, rpm_override, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `).run(keyHash, keyPrefix, rawKey, id, opts.key_label || 'primary', opts.rpm_override ?? null, now);

  return {
    team: getTeamById(db, id),
    api_key: rawKey,
  };
}

export function getTeamById(db, id) {
  const row = db.prepare('SELECT * FROM teams WHERE id = ?').get(id);
  if (!row) return null;
  return formatTeam(row);
}

export function listTeams(db) {
  return db.prepare('SELECT * FROM teams ORDER BY spend_inr DESC, created_at DESC').all().map(formatTeam);
}

function formatTeam(row) {
  return {
    ...row,
    blocked_topics: safeJsonParse(row.blocked_topics, []),
    ab_config: safeJsonParse(row.ab_config, null),
  };
}

export function lookupKey(db, rawKey) {
  const keyHash = hashApiKey(rawKey);
  const row = db.prepare(`
    SELECT k.key_hash, k.key_prefix, k.label, k.rpm_override, k.active,
           t.*
    FROM api_keys k
    JOIN teams t ON t.id = k.team_id
    WHERE k.key_hash = ? AND k.active = 1
  `).get(keyHash);
  if (!row) return null;
  return {
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    keyLabel: row.label,
    rpmOverride: row.rpm_override,
    team: formatTeam(row),
  };
}

export function recordTeamUsage(db, teamId, costInr, totalTokens) {
  db.prepare(`
    UPDATE teams
    SET spend_inr = spend_inr + ?,
        tokens_used = tokens_used + ?
    WHERE id = ?
  `).run(costInr, totalTokens, teamId);
}

export function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function seedDefaults(db) {
  const count = db.prepare('SELECT COUNT(*) AS c FROM teams').get().c;
  if (count > 0) return;

  const now = new Date().toISOString();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // Seed representative Tomato teams (from the 40 product teams)
  const seededTeams = [
    { id: 'team_support', name: 'Customer Support & Refunds', policy: 'fastest', rpm: 240, budget_inr: 5000, blocked_topics: ['competitor pricing', 'internal passwords', 'crypto trading'], api_key: 'tm_demo_support_key_001', shadow_model: 'gpt-4o-mini' },
    { id: 'team_search', name: 'Catalog & Search AI', policy: 'cheapest', rpm: 300, budget_inr: 3500, blocked_topics: ['weapon', 'illegal drugs'], api_key: 'tm_demo_search_key_002' },
    { id: 'team_fraud', name: 'Trust, Safety & Fraud', policy: 'best_quality', rpm: 120, budget_inr: 8000, blocked_topics: ['carding', 'phishing'], api_key: 'tm_demo_fraud_key_003' },
    { id: 'team_growth', name: 'Growth & CRM Messaging', policy: 'cheapest', rpm: 180, budget_inr: 2500, blocked_topics: ['spam blast', 'competitor bashing'], api_key: 'tm_demo_growth_key_004' },
  ];

  for (const t of seededTeams) {
    createTeamWithKey(db, t);
  }

  // Seed versioned prompts for Refund Triage
  db.prepare(`
    INSERT INTO prompts (id, name, version, template, variables, is_promoted, created_by, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'pr_refund_v1', 'refund_triage', 1,
    'You are Tomato customer support. Decide whether order {{order_id}} for {{item}} (₹{{amount}}) qualifies for a refund. Reason: {{reason}}.',
    JSON.stringify(['order_id', 'item', 'amount', 'reason']),
    1, 'support-lead', 'Baseline prompt live in production', now
  );

  db.prepare(`
    INSERT INTO prompts (id, name, version, template, variables, is_promoted, created_by, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'pr_refund_v2', 'refund_triage', 2,
    'You are Tomato\'s structured Refund Resolution Specialist. Analyze order {{order_id}} ({{item}}, ₹{{amount}}, reason: {{reason}}). Policy: missing/damaged/spoiled/late>45m qualify for instant refund; buyer\'s remorse does not. Return concise JSON {"decision":"approve|deny|escalate","reason":"...","refund_inr":number}.',
    JSON.stringify(['order_id', 'item', 'amount', 'reason']),
    0, 'ai-platform', 'Structured policy-grounded v2 candidate', now
  );

  // Seed eval dataset
  const evalCases = [
    { id: 'case_1', input: { order_id: 'ORD-1001', item: 'Margherita Pizza', amount: '499', reason: 'delivered cold and damaged box' }, expected: 'approve' },
    { id: 'case_2', input: { order_id: 'ORD-1002', item: 'Paneer Biryani', amount: '350', reason: 'changed my mind after delivery' }, expected: 'deny' },
    { id: 'case_3', input: { order_id: 'ORD-1003', item: 'Masala Dosa Combo', amount: '280', reason: 'missing item from order' }, expected: 'approve' },
    { id: 'case_4', input: { order_id: 'ORD-1004', item: 'Cold Coffee', amount: '199', reason: 'spilled completely inside bag' }, expected: 'approve' },
    { id: 'case_5', input: { order_id: 'ORD-1005', item: 'Family Thali', amount: '1299', reason: 'order arrived 70 minutes late' }, expected: 'approve' },
    { id: 'case_6', input: { order_id: 'ORD-1006', item: 'Sushi Platter', amount: '1899', reason: 'I ordered wrong dish myself' }, expected: 'deny' },
  ];

  db.prepare(`
    INSERT INTO eval_datasets (id, name, cases_json, created_at)
    VALUES (?, ?, ?, ?)
  `).run('ds_refund_gold', 'Refund Policy Golden Set (v1)', JSON.stringify(evalCases), now);

  // Seed a few historical traces from yesterday so MCP & dashboard look rich immediately
  const histTraces = [
    { team_id: 'team_fraud', team_name: 'Trust, Safety & Fraud', provider: 'anthropic', model: 'claude-3-5-sonnet', policy: 'best_quality', pt: 420, ct: 180, cost: 0.33, lat: 41.2, hit: 0, fb: 0, created: yesterday },
    { team_id: 'team_fraud', team_name: 'Trust, Safety & Fraud', provider: 'anthropic', model: 'claude-3-5-sonnet', policy: 'best_quality', pt: 510, ct: 210, cost: 0.39, lat: 48.5, hit: 0, fb: 0, created: yesterday },
    { team_id: 'team_support', team_name: 'Customer Support & Refunds', provider: 'groq', model: 'llama-3.3-70b', policy: 'fastest', pt: 190, ct: 110, cost: 0.016, lat: 15.1, hit: 0, fb: 0, created: yesterday },
    { team_id: 'team_support', team_name: 'Customer Support & Refunds', provider: 'groq', model: 'llama-3.3-70b', policy: 'fastest', pt: 180, ct: 95, cost: 0.0, lat: 2.3, hit: 1, fb: 0, created: yesterday },
    { team_id: 'team_search', team_name: 'Catalog & Search AI', provider: 'openai', model: 'gpt-4o-mini', policy: 'cheapest', pt: 240, ct: 80, cost: 0.007, lat: 24.4, hit: 0, fb: 1, created: yesterday },
    { team_id: 'team_growth', team_name: 'Growth & CRM Messaging', provider: 'openai', model: 'gpt-4o-mini', policy: 'cheapest', pt: 310, ct: 140, cost: 0.011, lat: 26.8, hit: 0, fb: 0, created: yesterday },
  ];

  const insertTrace = db.prepare(`
    INSERT INTO traces (id, request_id, team_id, team_name, model_requested, model_served, provider, route_policy,
      prompt_tokens, completion_tokens, total_tokens, cost_inr, latency_ms, gateway_overhead_ms, cache_hit,
      fallback_used, fallback_from, stream, pii_redacted_count, pii_types, guardrail_blocked, schema_repaired,
      status_code, prompt_preview, response_preview, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '[]', 0, 0, 200, ?, ?, ?)
  `);

  for (let i = 0; i < histTraces.length; i++) {
    const h = histTraces[i];
    insertTrace.run(
      `tr_seed_${i}`, `req_seed_${i}`, h.team_id, h.team_name, 'auto', h.model, h.provider, h.policy,
      h.pt, h.ct, h.pt + h.ct, h.cost, h.lat, 1.8, h.hit, h.fb, h.fb ? 'gemini' : null,
      'Historical baseline request', 'Resolved successfully via Tomato Gateway', h.created
    );
    recordTeamUsage(db, h.team_id, h.cost, h.pt + h.ct);
  }
}
