import crypto from 'node:crypto';
import { recordTeamUsage } from './db.js';
import { redactPII } from './guardrails.js';

/**
 * Async Trace Pipeline
 * Hot path ends at enqueue() — an O(1) push to a bounded in-memory ring queue
 * (or Redis Streams XADD in docker-compose production mode).
 * A background drainer flushes batches to SQLite WAL / Postgres without ever blocking client responses.
 */
export class AsyncTracePipeline {
  constructor(db, { flushIntervalMs = 150, maxBatchSize = 50, maxQueueSize = 10_000, redisClient = null } = {}) {
    this.db = db;
    this.redis = redisClient;
    this.flushIntervalMs = flushIntervalMs;
    this.maxBatchSize = maxBatchSize;
    this.maxQueueSize = maxQueueSize;
    this.queue = [];
    this.dropped = 0;
    this.written = 0;
    this.streamPublished = 0;
    this.timer = null;

    this.insertStmt = this.db.prepare(`
      INSERT INTO traces (
        id, request_id, team_id, team_name, model_requested, model_served, provider, route_policy,
        prompt_tokens, completion_tokens, total_tokens, cost_inr, latency_ms, gateway_overhead_ms,
        cache_hit, fallback_used, fallback_from, stream, pii_redacted_count, pii_types,
        guardrail_blocked, schema_repaired, shadow_model, shadow_latency_ms, ab_variant,
        status_code, error, prompt_preview, response_preview, tool_calls_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.flush(), this.flushIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush(true);
  }

  /**
   * Non-blocking enqueue called AFTER response is finalized / flushed.
   * Ensures PII is ALWAYS scrubbed before entering the trace log.
   */
  enqueue(event) {
    if (this.queue.length >= this.maxQueueSize) {
      this.dropped += 1;
      return false;
    }

    // Defense-in-depth PII scrub on previews before storing in trace pipeline
    const safePrompt = redactPII(String(event.prompt_preview || '').slice(0, 300)).text;
    const safeResponse = redactPII(String(event.response_preview || '').slice(0, 300)).text;

    const record = {
      id: `tr_${crypto.randomBytes(8).toString('hex')}`,
      request_id: event.request_id || `req_${crypto.randomBytes(6).toString('hex')}`,
      team_id: event.team_id,
      team_name: event.team_name || null,
      model_requested: event.model_requested || 'auto',
      model_served: event.model_served || null,
      provider: event.provider || null,
      route_policy: event.route_policy || null,
      prompt_tokens: Number(event.prompt_tokens || 0),
      completion_tokens: Number(event.completion_tokens || 0),
      total_tokens: Number(event.total_tokens || 0),
      cost_inr: Number(event.cost_inr || 0),
      latency_ms: Number(event.latency_ms || 0),
      gateway_overhead_ms: Number(event.gateway_overhead_ms || 0),
      cache_hit: event.cache_hit ? 1 : 0,
      fallback_used: event.fallback_used ? 1 : 0,
      fallback_from: event.fallback_from || null,
      stream: event.stream ? 1 : 0,
      pii_redacted_count: Number(event.pii_redacted_count || 0),
      pii_types: JSON.stringify(event.pii_types || []),
      guardrail_blocked: event.guardrail_blocked ? 1 : 0,
      schema_repaired: event.schema_repaired ? 1 : 0,
      shadow_model: event.shadow_model || null,
      shadow_latency_ms: event.shadow_latency_ms ?? null,
      ab_variant: event.ab_variant || null,
      status_code: Number(event.status_code || 200),
      error: event.error ? String(event.error).slice(0, 240) : null,
      prompt_preview: safePrompt,
      response_preview: safeResponse,
      tool_calls_count: Number(event.tool_calls_count || 0),
      usage_reconciled: Boolean(event.usage_reconciled),
      created_at: event.created_at || new Date().toISOString(),
    };
    this.queue.push(record);
    // Optional non-blocking Redis Streams fan-out (when REDIS_URL is set)
    if (this.redis?.enabled) {
      this.redis
        .xadd('tomato:traces', { request_id: record.request_id, team_id: record.team_id, payload: JSON.stringify(record) })
        .then(() => { this.streamPublished += 1; })
        .catch(() => { /* local WAL remains source of truth */ });
    }
    return true;
  }

  flush(all = false) {
    if (this.queue.length === 0) return 0;
    const count = all ? this.queue.length : Math.min(this.queue.length, this.maxBatchSize);
    const batch = this.queue.splice(0, count);

    try {
      this.db.exec('BEGIN');
      for (const t of batch) {
        this.insertStmt.run(
          t.id, t.request_id, t.team_id, t.team_name, t.model_requested, t.model_served, t.provider, t.route_policy,
          t.prompt_tokens, t.completion_tokens, t.total_tokens, t.cost_inr, t.latency_ms, t.gateway_overhead_ms,
          t.cache_hit, t.fallback_used, t.fallback_from, t.stream, t.pii_redacted_count, t.pii_types,
          t.guardrail_blocked, t.schema_repaired, t.shadow_model, t.shadow_latency_ms, t.ab_variant,
          t.status_code, t.error, t.prompt_preview, t.response_preview, t.tool_calls_count, t.created_at
        );
        if (!t.usage_reconciled && (t.cost_inr > 0 || t.total_tokens > 0)) {
          recordTeamUsage(this.db, t.team_id, t.cost_inr, t.total_tokens);
        }
      }
      this.db.exec('COMMIT');
      this.written += batch.length;
      return batch.length;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      // Re-queue failed items up to capacity
      this.queue.unshift(...batch.slice(0, Math.max(0, this.maxQueueSize - this.queue.length)));
      console.error('[trace-pipeline] flush error:', err.message);
      return 0;
    }
  }

  getStats() {
    return {
      queueDepth: this.queue.length,
      written: this.written,
      dropped: this.dropped,
      streamPublished: this.streamPublished,
      redisStreamsEnabled: Boolean(this.redis?.enabled),
    };
  }
}
