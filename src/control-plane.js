import crypto from 'node:crypto';
import { config, PROVIDER_CATALOG, KNOWN_MODELS } from './config.js';
import {
  createTeamWithKey,
  listTeams,
  getTeamById,
  generateApiKey,
  hashApiKey,
  lookupKey,
  promotePromptVersion,
  safeJsonParse,
} from './db.js';
import { callProvider, hasRealProviderKey } from './providers.js';
import { calculateCostInr } from './router.js';

const VALID_POLICIES = new Set(['cheapest', 'fastest', 'best_quality', 'quality', 'auto']);

export function scoreEvalOutput(rawOut, expected) {
  const exp = String(expected || '').trim().toLowerCase();
  const str = String(rawOut || '').trim();
  // 1. Try structured JSON first
  try {
    const cleaned = str.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed.decision === 'string') {
      return parsed.decision.trim().toLowerCase() === exp;
    }
  } catch {
    // Fall through to semantic regex matching
  }
  const hasDeny = /\b(deny|denied|does not qualify|not qualify|ineligible|reject|rejected)\b/i.test(str);
  const hasApprove = /\b(approve|approved|qualifies|eligible|full refund|instant refund)\b/i.test(str);
  if (hasDeny && !hasApprove) return exp === 'deny';
  if (hasApprove && !hasDeny) return exp === 'approve';
  return str.toLowerCase().includes(exp);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

export function renderPromptTemplate(template, vars = {}) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) =>
    vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`
  );
}

export function createControlPlaneRouter({ db, circuitBreaker, semanticCache, tracePipeline, redisClient = null }) {
  return async function handleControlPlane(req, res, url, body) {
    const pathname = url.pathname;
    const method = req.method;

    // ─── REQUIRED EVAL HOOKS ──────────────────────────────────────────────
    if (pathname === '/api/eval/team' && method === 'POST') {
      if (!config.enableEvalHooks) {
        return sendJson(res, 403, { error: 'Eval hooks disabled' });
      }
      if (body?.policy !== undefined && !VALID_POLICIES.has(body.policy)) {
        return sendJson(res, 400, { error: `Invalid policy "${body.policy}"` });
      }
      if (body?.rpm !== undefined && (!Number.isFinite(Number(body.rpm)) || Number(body.rpm) <= 0)) {
        return sendJson(res, 400, { error: 'rpm must be a positive number' });
      }
      if (body?.budget_inr !== undefined && (!Number.isFinite(Number(body.budget_inr)) || Number(body.budget_inr) < 0)) {
        return sendJson(res, 400, { error: 'budget_inr must be >= 0' });
      }
      const created = createTeamWithKey(db, {
        name: body?.name || `Eval Team ${crypto.randomBytes(2).toString('hex')}`,
        policy: body?.policy || 'cheapest',
        rpm: body?.rpm,
        budget_inr: body?.budget_inr,
        blocked_topics: body?.blocked_topics,
      });
      return sendJson(res, 200, {
        api_key: created.api_key,
        team_id: created.team.id,
        team: created.team,
      });
    }

    if (pathname === '/api/eval/providers' && method === 'GET') {
      if (!config.enableEvalHooks) {
        return sendJson(res, 403, { error: 'Eval hooks disabled' });
      }
      return sendJson(res, 200, {
        providers: PROVIDER_CATALOG.map((p) => p.name),
      });
    }

    // ─── HEALTH & MODELS (Kubernetes-ready liveness / readiness / status) ──
    if (pathname === '/health/live' && method === 'GET') {
      return sendJson(res, 200, { status: 'alive', uptime_sec: Math.round(process.uptime()) });
    }

    if (pathname === '/health/ready' && method === 'GET') {
      try {
        db.prepare('SELECT 1 AS ok').get();
        return sendJson(res, 200, { status: 'ready', db: 'ok', trace_pipeline: tracePipeline.getStats() });
      } catch (err) {
        return sendJson(res, 503, { status: 'not_ready', db: 'error', error: err.message });
      }
    }

    if (pathname === '/health/deep' && method === 'GET') {
      const checks = {};
      const dbStart = performance.now();
      try {
        db.prepare('SELECT 1 AS ok').get();
        const teamCount = db.prepare('SELECT COUNT(*) AS c FROM teams').get().c;
        checks.database = { status: 'pass', latency_ms: Number((performance.now() - dbStart).toFixed(2)), teams: teamCount };
      } catch (err) {
        checks.database = { status: 'fail', error: err.message };
      }

      if (redisClient?.enabled) {
        const rStart = performance.now();
        const ok = await redisClient.ping();
        checks.redis = { status: ok ? 'pass' : 'fail', latency_ms: Number((performance.now() - rStart).toFixed(2)) };
      } else {
        checks.redis = { status: 'skip', mode: 'in-memory-fallback' };
      }

      const mem = process.memoryUsage();
      const heapRatio = mem.heapUsed / Math.max(1, mem.heapTotal);
      checks.memory = {
        status: heapRatio < 0.92 ? 'pass' : 'warn',
        rss_mb: Number((mem.rss / 1024 / 1024).toFixed(1)),
        heap_used_mb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      };

      const qStats = tracePipeline.getStats();
      checks.trace_pipeline = { status: qStats.dropped === 0 ? 'pass' : 'warn', ...qStats };

      const cbs = circuitBreaker.getStatus();
      const openBreakers = Object.entries(cbs).filter(([, v]) => v.state === 'OPEN').map(([k]) => k);
      checks.circuit_breakers = { status: openBreakers.length === 0 ? 'pass' : 'warn', open: openBreakers };

      const allPass = checks.database.status === 'pass' && (checks.redis.status !== 'fail');
      return sendJson(res, allPass ? 200 : 503, {
        status: allPass ? 'healthy' : 'degraded',
        uptime_sec: Math.round(process.uptime()),
        node_env: config.nodeEnv,
        checks,
      });
    }

    if (pathname === '/api/backup' && method === 'POST') {
      const counts = {
        teams: db.prepare('SELECT COUNT(*) AS c FROM teams').get().c,
        prompts: db.prepare('SELECT COUNT(*) AS c FROM prompts').get().c,
        eval_runs: db.prepare('SELECT COUNT(*) AS c FROM eval_runs').get().c,
        traces: db.prepare('SELECT COUNT(*) AS c FROM traces').get().c,
      };
      return sendJson(res, 200, {
        exported_at: new Date().toISOString(),
        counts,
        teams: listTeams(db),
        prompts: db.prepare('SELECT * FROM prompts').all(),
      });
    }

    if (pathname === '/health' && method === 'GET') {
      let dbOk = false;
      try {
        db.prepare('SELECT 1 AS ok').get();
        dbOk = true;
      } catch {
        dbOk = false;
      }
      const mem = process.memoryUsage();
      return sendJson(res, dbOk ? 200 : 503, {
        status: dbOk ? 'ok' : 'degraded',
        service: 'tomato-ai-platform',
        uptime_sec: Math.round(process.uptime()),
        memory_mb: Number((mem.rss / 1024 / 1024).toFixed(1)),
        db: dbOk ? 'ok' : 'error',
        providers: PROVIDER_CATALOG.map((p) => p.name),
        circuit_breakers: circuitBreaker.getStatus(),
        cache: semanticCache.getMetrics(),
        trace_pipeline: tracePipeline.getStats(),
      });
    }

    if (pathname === '/v1/models' && method === 'GET') {
      return sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'auto', object: 'model', owned_by: 'tomato-gateway' },
          ...PROVIDER_CATALOG.map((p) => ({ id: p.model, object: 'model', owned_by: p.name })),
        ],
      });
    }

    // ─── TENANT-SCOPED SELF-SERVICE ENDPOINTS (Team Bearer Auth) ─────────
    if ((pathname === '/v1/traces' || pathname === '/v1/team') && method === 'GET') {
      const authHeader = req.headers['authorization'] || '';
      const rawKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!rawKey) {
        return sendJson(res, 401, { error: { message: 'Missing Authorization: Bearer <api_key>', type: 'authentication_error' } });
      }
      const keyCtx = lookupKey(db, rawKey);
      if (!keyCtx) {
        return sendJson(res, 401, { error: { message: 'Invalid or revoked API key', type: 'authentication_error' } });
      }
      const requestedTeamId = url.searchParams.get('team_id');
      if (requestedTeamId && requestedTeamId !== keyCtx.team.id) {
        return sendJson(res, 403, { error: { message: 'Forbidden: cannot access another team data', type: 'authorization_error' } });
      }
      if (pathname === '/v1/team') {
        const keys = db.prepare('SELECT key_prefix, label, active, rpm_override, created_at FROM api_keys WHERE team_id = ?').all(keyCtx.team.id);
        return sendJson(res, 200, { team: { ...keyCtx.team, keys } });
      }
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const rows = db.prepare('SELECT * FROM traces WHERE team_id = ? ORDER BY created_at DESC LIMIT ?').all(keyCtx.team.id, limit);
      return sendJson(res, 200, {
        traces: rows.map((r) => ({ ...r, pii_types: safeJsonParse(r.pii_types, []) })),
      });
    }

    // ─── PROMETHEUS METRICS EXPORT (/metrics) ─────────────────────────────
    if (pathname === '/metrics' && method === 'GET') {
      const rows = db.prepare('SELECT latency_ms, status_code, cache_hit, fallback_used, pii_redacted_count, cost_inr FROM traces ORDER BY created_at DESC LIMIT 5000').all();
      const lats = rows.map((r) => Number(r.latency_ms || 0)).sort((a, b) => a - b);
      const total = rows.length;
      const errors = rows.filter((r) => r.status_code >= 400).length;
      const hits = rows.filter((r) => r.cache_hit === 1).length;
      const fbs = rows.filter((r) => r.fallback_used === 1).length;
      const pii = rows.reduce((a, r) => a + Number(r.pii_redacted_count || 0), 0);
      const spend = rows.reduce((a, r) => a + Number(r.cost_inr || 0), 0);
      const q = tracePipeline.getStats();
      const cb = circuitBreaker.getStatus();
      const stateVal = (s) => (s === 'OPEN' ? 2 : s === 'HALF_OPEN' ? 1 : 0);

      const lines = [
        '# HELP tomato_requests_total Total requests recorded in trace store',
        '# TYPE tomato_requests_total counter',
        `tomato_requests_total ${total}`,
        '# HELP tomato_errors_total Total 4xx/5xx requests',
        '# TYPE tomato_errors_total counter',
        `tomato_errors_total ${errors}`,
        '# HELP tomato_cache_hits_total Total semantic cache hits',
        '# TYPE tomato_cache_hits_total counter',
        `tomato_cache_hits_total ${hits}`,
        '# HELP tomato_fallbacks_total Total automatic provider fallbacks',
        '# TYPE tomato_fallbacks_total counter',
        `tomato_fallbacks_total ${fbs}`,
        '# HELP tomato_pii_redactions_total Total PII entities redacted',
        '# TYPE tomato_pii_redactions_total counter',
        `tomato_pii_redactions_total ${pii}`,
        '# HELP tomato_spend_inr_total Total INR spend tracked',
        '# TYPE tomato_spend_inr_total counter',
        `tomato_spend_inr_total ${spend.toFixed(6)}`,
        '# HELP tomato_latency_p50_ms Median request latency in ms',
        '# TYPE tomato_latency_p50_ms gauge',
        `tomato_latency_p50_ms ${percentile(lats, 50)}`,
        '# HELP tomato_latency_p90_ms 90th percentile request latency in ms',
        '# TYPE tomato_latency_p90_ms gauge',
        `tomato_latency_p90_ms ${percentile(lats, 90)}`,
        '# HELP tomato_latency_p95_ms 95th percentile request latency in ms',
        '# TYPE tomato_latency_p95_ms gauge',
        `tomato_latency_p95_ms ${percentile(lats, 95)}`,
        '# HELP tomato_trace_queue_depth Current async trace queue depth',
        '# TYPE tomato_trace_queue_depth gauge',
        `tomato_trace_queue_depth ${q.queueDepth}`,
        '# HELP tomato_trace_dropped_total Dropped trace events',
        '# TYPE tomato_trace_dropped_total counter',
        `tomato_trace_dropped_total ${q.dropped}`,
        '# HELP tomato_circuit_breaker_state Circuit breaker state (0=CLOSED,1=HALF_OPEN,2=OPEN)',
        '# TYPE tomato_circuit_breaker_state gauge',
        ...Object.entries(cb).map(([name, info]) => `tomato_circuit_breaker_state{provider="${name}"} ${stateVal(info.state)}`),
      ];
      const text = lines.join('\n') + '\n';
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'content-length': Buffer.byteLength(text) });
      return res.end(text);
    }

    // ─── REAL-TIME COST SAVINGS & ANOMALY INSIGHTS (/api/insights) ────────
    if (pathname === '/api/insights' && method === 'GET') {
      const rows = db.prepare('SELECT team_id, team_name, provider, prompt_tokens, completion_tokens, cost_inr, cache_hit, status_code FROM traces').all();
      const uncached = rows.filter((r) => !r.cache_hit && r.cost_inr > 0);
      const avgUncachedCost = uncached.length ? uncached.reduce((a, r) => a + Number(r.cost_inr), 0) / uncached.length : 0;
      const cacheHits = rows.filter((r) => r.cache_hit === 1).length;
      const cacheSavingsInr = Number((cacheHits * avgUncachedCost).toFixed(4));

      // Baseline comparison: what if every request used claude-3-5-sonnet (₹0.25/1k in, ₹1.25/1k out)?
      const baselineInr = rows.reduce(
        (a, r) => a + (Number(r.prompt_tokens || 0) / 1000) * 0.25 + (Number(r.completion_tokens || 0) / 1000) * 1.25,
        0
      );
      const actualInr = rows.reduce((a, r) => a + Number(r.cost_inr || 0), 0);
      const routingSavingsInr = Number(Math.max(0, baselineInr - actualInr).toFixed(4));
      const savingsPct = baselineInr > 0 ? Number((((baselineInr - actualInr) / baselineInr) * 100).toFixed(1)) : 0;

      // Live anomaly alerts (computed strictly from real DB state)
      const alerts = [];
      const teams = listTeams(db);
      for (const t of teams) {
        const pct = t.budget_inr > 0 ? (t.spend_inr / t.budget_inr) * 100 : 100;
        if (pct >= 80) {
          alerts.push({
            severity: pct >= 100 ? 'critical' : 'warning',
            type: 'budget',
            team: t.name,
            message: `${t.name} is at ${pct.toFixed(1)}% of its ₹${t.budget_inr} budget.`,
          });
        }
      }
      for (const [prov, info] of Object.entries(circuitBreaker.getStatus())) {
        if (info.state === 'OPEN') {
          alerts.push({
            severity: 'critical',
            type: 'circuit_breaker',
            provider: prov,
            message: `Circuit breaker OPEN for provider "${prov}" — traffic failing over automatically.`,
          });
        }
      }

      return sendJson(res, 200, {
        actual_spend_inr: Number(actualInr.toFixed(4)),
        baseline_all_premium_inr: Number(baselineInr.toFixed(4)),
        routing_savings_inr: routingSavingsInr,
        cache_savings_inr: cacheSavingsInr,
        total_savings_pct: savingsPct,
        alerts,
      });
    }

    // ─── OBSERVABILITY METRICS & TRACES ───────────────────────────────────
    if (pathname === '/api/metrics' && method === 'GET') {
      // Flush pending async traces for up-to-date dashboard numbers
      const rows = db.prepare('SELECT * FROM traces ORDER BY created_at DESC LIMIT 2000').all();
      const latencies = rows.map((r) => Number(r.latency_ms || 0)).sort((a, b) => a - b);
      const overheads = rows.map((r) => Number(r.gateway_overhead_ms || 0)).sort((a, b) => a - b);
      const total = rows.length;
      const errors = rows.filter((r) => r.status_code >= 400).length;
      const cacheHits = rows.filter((r) => r.cache_hit === 1).length;
      const fallbacks = rows.filter((r) => r.fallback_used === 1).length;
      const piiRedactions = rows.reduce((acc, r) => acc + Number(r.pii_redacted_count || 0), 0);
      const totalSpend = rows.reduce((acc, r) => acc + Number(r.cost_inr || 0), 0);

      const spendByTeam = db.prepare(`
        SELECT team_id, COALESCE(team_name, team_id) AS team_name,
               COUNT(*) AS requests,
               ROUND(SUM(cost_inr), 4) AS spend_inr,
               SUM(total_tokens) AS total_tokens,
               SUM(cache_hit) AS cache_hits,
               SUM(fallback_used) AS fallbacks,
               SUM(pii_redacted_count) AS pii_redacted
        FROM traces
        GROUP BY team_id
        ORDER BY spend_inr DESC
      `).all();

      return sendJson(res, 200, {
        summary: {
          total_requests: total,
          p50_latency_ms: percentile(latencies, 50),
          p90_latency_ms: percentile(latencies, 90),
          p95_latency_ms: percentile(latencies, 95),
          p95_gateway_overhead_ms: percentile(overheads, 95),
          error_rate_pct: total > 0 ? Number(((errors / total) * 100).toFixed(2)) : 0,
          cache_hit_rate_pct: total > 0 ? Number(((cacheHits / total) * 100).toFixed(2)) : 0,
          fallback_count: fallbacks,
          pii_redactions: piiRedactions,
          total_spend_inr: Number(totalSpend.toFixed(4)),
        },
        spend_by_team: spendByTeam,
        circuit_breakers: circuitBreaker.getStatus(),
        cache: semanticCache.getMetrics(),
        trace_pipeline: tracePipeline.getStats(),
      });
    }

    // ─── RAW FAILURE & INCIDENT ANALYSIS (/api/failures) ──────────────────
    if (pathname === '/api/failures' && method === 'GET') {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const rows = db.prepare(`
        SELECT request_id, team_id, team_name, provider, model_served, route_policy,
               status_code, error, fallback_used, fallback_from, guardrail_blocked,
               schema_repaired, pii_redacted_count, latency_ms, prompt_preview, created_at
        FROM traces
        WHERE status_code >= 400 OR fallback_used = 1 OR guardrail_blocked = 1 OR schema_repaired = 1 OR error IS NOT NULL
        ORDER BY created_at DESC
        LIMIT ?
      `).all(limit);

      const byStatus = {};
      const byProvider = {};
      for (const r of rows) {
        byStatus[r.status_code] = (byStatus[r.status_code] || 0) + 1;
        const pKey = r.fallback_from || r.provider || 'unknown';
        byProvider[pKey] = (byProvider[pKey] || 0) + 1;
      }

      return sendJson(res, 200, {
        total_incidents: rows.length,
        by_status: byStatus,
        by_provider: byProvider,
        incidents: rows,
      });
    }

    // ─── SHADOW TRAFFIC COMPARISON REPORT (G3) ────────────────────────────
    if (pathname === '/api/shadow-report' && method === 'GET') {
      const prodRows = db.prepare("SELECT latency_ms, cost_inr, status_code, provider, model_served FROM traces WHERE route_policy != 'shadow' OR route_policy IS NULL").all();
      const shadowRows = db.prepare("SELECT latency_ms, cost_inr, status_code, provider, model_served, shadow_model FROM traces WHERE route_policy = 'shadow'").all();

      const summarize = (rows) => {
        const lats = rows.map((r) => Number(r.latency_ms || 0)).sort((a, b) => a - b);
        const avgLat = rows.length ? Number((lats.reduce((a, b) => a + b, 0) / rows.length).toFixed(2)) : 0;
        const errors = rows.filter((r) => r.status_code >= 400).length;
        return {
          samples: rows.length,
          avg_latency_ms: avgLat,
          p50_latency_ms: percentile(lats, 50),
          p90_latency_ms: percentile(lats, 90),
          p95_latency_ms: percentile(lats, 95),
          error_rate_pct: rows.length ? Number(((errors / rows.length) * 100).toFixed(2)) : 0,
        };
      };

      const prod = summarize(prodRows);
      const shadow = summarize(shadowRows);
      return sendJson(res, 200, {
        production: prod,
        shadow,
        latency_delta_ms: shadow.samples ? Number((shadow.p95_latency_ms - prod.p95_latency_ms).toFixed(2)) : null,
        recommendation:
          shadow.samples < 5
            ? 'collect_more_shadow_samples'
            : shadow.error_rate_pct <= prod.error_rate_pct && shadow.p95_latency_ms <= prod.p95_latency_ms
              ? 'candidate_ready_for_canary'
              : 'keep_current_production',
      });
    }

    if (pathname === '/api/traces' && method === 'GET') {
      const limit = Math.min(200, Number(url.searchParams.get('limit') || 50));
      const teamId = url.searchParams.get('team_id');
      const rows = teamId
        ? db.prepare('SELECT * FROM traces WHERE team_id = ? ORDER BY created_at DESC LIMIT ?').all(teamId, limit)
        : db.prepare('SELECT * FROM traces ORDER BY created_at DESC LIMIT ?').all(limit);
      return sendJson(res, 200, {
        traces: rows.map((r) => ({ ...r, pii_types: safeJsonParse(r.pii_types, []) })),
      });
    }

    // ─── TEAMS & KEYS MANAGEMENT ──────────────────────────────────────────
    if (pathname === '/api/teams' && method === 'GET') {
      const teams = listTeams(db).map((t) => {
        const keys = db.prepare('SELECT key_prefix, label, active, rpm_override, created_at FROM api_keys WHERE team_id = ?').all(t.id);
        return { ...t, keys };
      });
      return sendJson(res, 200, { teams });
    }

    if (pathname === '/api/teams' && method === 'POST') {
      if (body?.policy !== undefined && !VALID_POLICIES.has(body.policy)) {
        return sendJson(res, 400, { error: `Invalid policy "${body.policy}"` });
      }
      if (body?.rpm !== undefined && (!Number.isFinite(Number(body.rpm)) || Number(body.rpm) <= 0)) {
        return sendJson(res, 400, { error: 'rpm must be a positive number' });
      }
      if (body?.budget_inr !== undefined && (!Number.isFinite(Number(body.budget_inr)) || Number(body.budget_inr) < 0)) {
        return sendJson(res, 400, { error: 'budget_inr must be >= 0' });
      }
      const created = createTeamWithKey(db, body || {});
      return sendJson(res, 201, created);
    }

    const teamMatch = pathname.match(/^\/api\/teams\/([^/]+)$/);
    if (teamMatch && method === 'PATCH') {
      const teamId = teamMatch[1];
      const existing = getTeamById(db, teamId);
      if (!existing) return sendJson(res, 404, { error: 'Team not found' });

      if (body?.policy !== undefined && !VALID_POLICIES.has(body.policy)) {
        return sendJson(res, 400, { error: `Invalid policy "${body.policy}"` });
      }
      if (body?.rpm !== undefined && (!Number.isFinite(Number(body.rpm)) || Number(body.rpm) <= 0)) {
        return sendJson(res, 400, { error: 'rpm must be a positive number' });
      }
      if (body?.budget_inr !== undefined && (!Number.isFinite(Number(body.budget_inr)) || Number(body.budget_inr) < 0)) {
        return sendJson(res, 400, { error: 'budget_inr must be >= 0' });
      }
      if (body?.cache_threshold !== undefined && (Number(body.cache_threshold) < 0 || Number(body.cache_threshold) > 1)) {
        return sendJson(res, 400, { error: 'cache_threshold must be between 0 and 1' });
      }

      const policy = body?.policy ?? existing.policy;
      const rpm = body?.rpm !== undefined ? Number(body.rpm) : existing.rpm;
      const budgetInr = body?.budget_inr !== undefined ? Number(body.budget_inr) : existing.budget_inr;
      const blockedTopics = Array.isArray(body?.blocked_topics) ? body.blocked_topics : existing.blocked_topics;
      const cacheThreshold = body?.cache_threshold !== undefined ? Number(body.cache_threshold) : existing.cache_threshold;
      const shadowModel = body?.shadow_model !== undefined ? body.shadow_model : existing.shadow_model;

      db.prepare(`
        UPDATE teams SET policy = ?, rpm = ?, budget_inr = ?, blocked_topics = ?, cache_threshold = ?, shadow_model = ?
        WHERE id = ?
      `).run(policy, rpm, budgetInr, JSON.stringify(blockedTopics), cacheThreshold, shadowModel || null, teamId);

      return sendJson(res, 200, { team: getTeamById(db, teamId) });
    }

    const teamKeyMatch = pathname.match(/^\/api\/teams\/([^/]+)\/keys$/);
    if (teamKeyMatch && method === 'POST') {
      const teamId = teamKeyMatch[1];
      const existing = getTeamById(db, teamId);
      if (!existing) return sendJson(res, 404, { error: 'Team not found' });
      const rawKey = generateApiKey('tm');
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO api_keys (key_hash, key_prefix, team_id, label, rpm_override, active, created_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(hashApiKey(rawKey), rawKey.slice(0, 10) + '...', teamId, body?.label || 'secondary', body?.rpm_override ?? null, now);
      return sendJson(res, 201, { api_key: rawKey, key_prefix: rawKey.slice(0, 10) + '...' });
    }

    // ─── PROMPT REGISTRY (M6) ─────────────────────────────────────────────
    if (pathname === '/api/prompts' && method === 'GET') {
      const prompts = db.prepare('SELECT * FROM prompts ORDER BY name ASC, version DESC').all()
        .map((p) => ({ ...p, variables: safeJsonParse(p.variables, []), is_promoted: Boolean(p.is_promoted) }));
      return sendJson(res, 200, { prompts });
    }

    if (pathname === '/api/prompts' && method === 'POST') {
      const name = String(body?.name || '').trim();
      const template = String(body?.template || '');
      if (!name || !template) return sendJson(res, 400, { error: 'name and template required' });
      const maxV = db.prepare('SELECT MAX(version) AS mv FROM prompts WHERE name = ?').get(name).mv || 0;
      const version = maxV + 1;
      const vars = [...new Set([...template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]))];
      const id = `pr_${name}_v${version}_${crypto.randomBytes(2).toString('hex')}`;
      db.prepare(`
        INSERT INTO prompts (id, name, version, template, variables, is_promoted, created_by, notes, created_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
      `).run(id, name, version, template, JSON.stringify(vars), body?.created_by || 'admin', body?.notes || '', new Date().toISOString());
      return sendJson(res, 201, { id, name, version, variables: vars, is_promoted: false });
    }

    const promoteMatch = pathname.match(/^\/api\/prompts\/([^/]+)\/promote$/);
    if (promoteMatch && method === 'POST') {
      const promptId = promoteMatch[1];
      const promoted = promotePromptVersion(db, promptId);
      if (!promoted) return sendJson(res, 404, { error: 'Prompt version not found' });
      return sendJson(res, 200, { promoted });
    }

    // ─── EVAL DATASETS & COMPARISON RUNS (M6) ─────────────────────────────
    if (pathname === '/api/evals/datasets' && method === 'GET') {
      const ds = db.prepare('SELECT * FROM eval_datasets ORDER BY created_at DESC').all()
        .map((d) => ({ ...d, cases: safeJsonParse(d.cases_json, []) }));
      return sendJson(res, 200, { datasets: ds });
    }

    if (pathname === '/api/evals/runs' && method === 'GET') {
      const runs = db.prepare('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 25').all()
        .map((r) => ({ ...r, summary: safeJsonParse(r.summary_json, {}) }));
      return sendJson(res, 200, { runs });
    }

    if (pathname === '/api/evals/run' && method === 'POST') {
      const promptName = body?.prompt_name || 'refund_triage';
      const datasetId = body?.dataset_id || 'ds_refund_gold';
      const modelNames = Array.isArray(body?.models) && body.models.length >= 2
        ? body.models
        : ['gpt-4o-mini', 'gemini-2.5-flash'];

      for (const m of modelNames) {
        if (!KNOWN_MODELS.has(m)) {
          return sendJson(res, 400, { error: `Unknown eval model "${m}"` });
        }
      }

      const dataset = db.prepare('SELECT * FROM eval_datasets WHERE id = ?').get(datasetId);
      if (!dataset) return sendJson(res, 404, { error: 'Dataset not found' });
      const cases = safeJsonParse(dataset.cases_json, []);
      const versions = db.prepare('SELECT * FROM prompts WHERE name = ? ORDER BY version ASC').all(promptName);
      if (versions.length === 0) return sendJson(res, 404, { error: 'No prompts found' });

      const matrix = [];
      for (const pv of versions) {
        for (const modelName of modelNames) {
          const spec = KNOWN_MODELS.get(modelName);
          const isReal = hasRealProviderKey(spec.name) && process.env.FORCE_SIMULATED_PROVIDERS !== 'true';
          let correct = 0;
          let totalLatency = 0;
          let totalCost = 0;

          for (const c of cases) {
            const promptText = renderPromptTemplate(pv.template, c.input);
            const t0 = performance.now();
            const comp = await callProvider({
              providerSpec: spec,
              body: { messages: [{ role: 'user', content: promptText }] },
            });
            totalLatency += performance.now() - t0;
            const out = String(comp.choices?.[0]?.message?.content || '');
            if (scoreEvalOutput(out, c.expected)) correct += 1;
            totalCost += calculateCostInr(spec, comp.usage?.prompt_tokens || 0, comp.usage?.completion_tokens || 0);
          }

          matrix.push({
            prompt_id: pv.id,
            prompt_version: pv.version,
            is_promoted: Boolean(pv.is_promoted),
            model: spec.model,
            provider: spec.name,
            mode: isReal ? 'real' : 'simulated',
            cases_total: cases.length,
            accuracy_pct: Number(((correct / Math.max(1, cases.length)) * 100).toFixed(1)),
            avg_latency_ms: Number((totalLatency / Math.max(1, cases.length)).toFixed(2)),
            total_cost_inr: Number(totalCost.toFixed(5)),
          });
        }
      }

      const runId = `eval_${crypto.randomBytes(5).toString('hex')}`;
      const summary = { prompt_name: promptName, dataset_name: dataset.name, matrix };
      db.prepare(`
        INSERT INTO eval_runs (id, prompt_name, dataset_id, status, summary_json, created_at)
        VALUES (?, ?, ?, 'completed', ?, ?)
      `).run(runId, promptName, datasetId, JSON.stringify(summary), new Date().toISOString());

      return sendJson(res, 200, { id: runId, ...summary });
    }

    // ─── CACHE INVALIDATION & CIRCUIT BREAKER RESET ───────────────────────
    if (pathname === '/api/cache/invalidate' && method === 'POST') {
      semanticCache.clearTeam(body?.team_id || undefined);
      return sendJson(res, 200, { cleared: body?.team_id || 'all', cache: semanticCache.getMetrics() });
    }

    if (pathname === '/api/circuit-breakers/reset' && method === 'POST') {
      circuitBreaker.reset(body?.provider);
      return sendJson(res, 200, { circuit_breakers: circuitBreaker.getStatus() });
    }

    return null; // Not handled by control plane
  };
}
