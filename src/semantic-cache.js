import crypto from 'node:crypto';
import { config } from './config.js';

/**
 * Team-Isolated Semantic Cache
 * Grounded in GPTCache (Bang, 2023) & MeanCache (Gill et al., 2024).
 *
 * Key anti-wrong-answer guarantees:
 * 1. Strict team_id isolation (no cross-team cache leakage ever).
 * 2. Scope isolation: model policy + temperature bucket + presence of tools/json_schema.
 * 3. High default cosine similarity threshold (tau = 0.94), configurable per team.
 * 4. Numeric & entity guard: if two queries contain different order IDs / numbers (e.g. ORD-1001 vs ORD-1002),
 *    cache hit is REJECTED even if embedding similarity > tau!
 * 5. Never caches tool-call responses or high-temperature (> 0.5) creative requests.
 */

const VECTOR_DIM = 192;

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'for', 'with',
  'by', 'about', 'into', 'through', 'please', 'can', 'you', 'me', 'my', 'i', 'hi', 'hello',
]);

// Light synonym canonicalization so genuine paraphrases cluster tightly
const SYNONYMS = {
  cost: 'price',
  pricing: 'price',
  fee: 'price',
  refunds: 'refund',
  reimburse: 'refund',
  reimbursement: 'refund',
  moneyback: 'refund',
  return: 'refund',
  delay: 'late',
  delayed: 'late',
  slow: 'late',
  hours: 'time',
  policy: 'rule',
  rules: 'rule',
  status: 'track',
  where: 'track',
  order: 'order',
  orders: 'order',
  cancel: 'cancel',
  cancellation: 'cancel',
  broken: 'damaged',
  crushed: 'damaged',
  spilled: 'damaged',
};

export function computeEmbedding(text) {
  const vec = new Float32Array(VECTOR_DIM);
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .trim();

  if (!normalized) return Array.from(vec);

  const tokens = normalized
    .split(/\s+/)
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t))
    .map((t) => SYNONYMS[t] || t);

  const effectiveTokens = tokens.length > 0 ? tokens : normalized.split(/\s+/);

  // Word unigrams (weight 1.0) + bigrams (weight 0.6) + char trigrams (weight 0.35)
  const addFeature = (feat, weight) => {
    const h = crypto.createHash('md5').update(feat).digest();
    const idx1 = h.readUInt16BE(0) % VECTOR_DIM;
    const idx2 = h.readUInt16BE(2) % VECTOR_DIM;
    const sign1 = (h[4] & 1) === 0 ? 1 : -1;
    const sign2 = (h[5] & 1) === 0 ? 1 : -1;
    vec[idx1] += sign1 * weight;
    vec[idx2] += sign2 * weight * 0.5;
  };

  for (let i = 0; i < effectiveTokens.length; i++) {
    const tok = effectiveTokens[i];
    addFeature(`w:${tok}`, 1.0);
    if (i + 1 < effectiveTokens.length) {
      addFeature(`bg:${tok}_${effectiveTokens[i + 1]}`, 0.6);
    }
    if (tok.length >= 4) {
      for (let j = 0; j <= tok.length - 3; j++) {
        addFeature(`c:${tok.slice(j, j + 3)}`, 0.18);
      }
    }
  }

  // L2 normalize
  let norm = 0;
  for (let i = 0; i < VECTOR_DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < VECTOR_DIM; i++) vec[i] /= norm;
  }
  return Array.from(vec);
}

/**
 * Optional real embedding hook (set EMBEDDING_PROVIDER=openai and OPENAI_API_KEY).
 * Falls back to fast deterministic local embedding when unconfigured.
 */
export async function computeEmbeddingAsync(text, { apiKey = process.env.OPENAI_API_KEY || '' } = {}) {
  if ((process.env.EMBEDDING_PROVIDER || '').toLowerCase() === 'openai' && /^sk-[A-Za-z0-9]/.test(apiKey)) {
    try {
      const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: String(text || '').slice(0, 4000) }),
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.data?.[0]?.embedding)) return data.data[0].embedding;
      }
    } catch {
      // Fallback to local embedding on network/API failure
    }
  }
  return computeEmbedding(text);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

/**
 * Extract critical entity tokens (numbers, ORD-xxxx, IDs) to prevent false semantic hits
 * like "What is status of ORD-1001?" matching "What is status of ORD-1002?"
 */
export function extractCriticalEntities(text) {
  const s = String(text || '').toUpperCase();
  const ids = s.match(/(?:ORD|INV|TXN|USER|SKU)[-_]?\d+|\b\d+\b/g) || [];
  return [...new Set(ids)].sort().join('|');
}

export class SemanticCache {
  constructor() {
    this.store = new Map(); // teamId -> array of entries
    this.stats = {
      lookups: 0,
      hits: 0,
      misses: 0,
      entityRejects: 0,
      evictions: 0,
    };
  }

  isCacheable(body) {
    if (!config.cacheEnabled) return false;
    if (Array.isArray(body.tools) && body.tools.length > 0) return false;
    if (body.temperature !== undefined && Number(body.temperature) > 0.5) return false;
    if (body.headers?.['x-tomato-cache'] === 'bypass') return false;
    return true;
  }

  buildPromptText(messages) {
    return (messages || [])
      .map((m) => `${m.role}:${typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')}`)
      .join('\n')
      .trim();
  }

  buildScopeKey(modelRequested, responseFormat, opts = {}) {
    const fmtHash = responseFormat
      ? crypto.createHash('sha256').update(JSON.stringify(responseFormat)).digest('hex').slice(0, 12)
      : 'plain';
    const temp = opts.temperature !== undefined ? Number(opts.temperature).toFixed(2) : 'def';
    const maxTok = opts.maxTokens !== undefined ? String(opts.maxTokens) : 'def';
    const topP = opts.topP !== undefined ? Number(opts.topP).toFixed(2) : 'def';
    const policy = opts.policy || 'def';
    const promptTag = opts.promptKey || 'none';
    return `${modelRequested || 'auto'}|${policy}|${fmtHash}|t=${temp}|m=${maxTok}|p=${topP}|pr=${promptTag}`;
  }

  lookup({ teamId, messages, modelRequested, responseFormat, threshold, ttlMs, scopeOpts }) {
    this.stats.lookups += 1;
    const entries = this.store.get(teamId);
    if (!entries || entries.length === 0) {
      this.stats.misses += 1;
      return null;
    }

    const now = Date.now();
    const effectiveThreshold = Number.isFinite(Number(threshold)) ? Number(threshold) : config.cacheThreshold;
    const promptText = this.buildPromptText(messages);
    const scopeKey = this.buildScopeKey(modelRequested, responseFormat, scopeOpts);
    const entities = extractCriticalEntities(promptText);
    const queryVec = computeEmbedding(promptText);

    // Prune expired lazily
    const valid = [];
    let bestMatch = null;
    let bestSim = -1;

    for (const entry of entries) {
      if (entry.expiresAt <= now) {
        this.stats.evictions += 1;
        continue;
      }
      valid.push(entry);
      if (entry.scopeKey !== scopeKey) continue;

      const sim = cosineSimilarity(queryVec, entry.embedding);
      if (sim > bestSim) {
        bestSim = sim;
        bestMatch = entry;
      }
    }
    this.store.set(teamId, valid);

    if (bestMatch && bestSim >= effectiveThreshold) {
      // Entity safety check — stop wrong answers when IDs/numbers differ
      if (bestMatch.entities !== entities) {
        this.stats.entityRejects += 1;
        this.stats.misses += 1;
        return null;
      }
      bestMatch.hitCount += 1;
      this.stats.hits += 1;
      return {
        similarity: Number(bestSim.toFixed(4)),
        response: bestMatch.response,
        modelServed: bestMatch.modelServed,
        provider: bestMatch.provider,
        hitCount: bestMatch.hitCount,
      };
    }

    this.stats.misses += 1;
    return null;
  }

  set({ teamId, messages, modelRequested, responseFormat, response, modelServed, provider, ttlMs, scopeOpts }) {
    if (!response || typeof response !== 'object') return;
    if (Array.isArray(response.choices?.[0]?.message?.tool_calls) && response.choices[0].message.tool_calls.length > 0) return;
    const promptText = this.buildPromptText(messages);
    const scopeKey = this.buildScopeKey(modelRequested, responseFormat, scopeOpts);
    const entities = extractCriticalEntities(promptText);
    const embedding = computeEmbedding(promptText);
    const now = Date.now();
    const effectiveTtl = Number.isFinite(Number(ttlMs)) && ttlMs > 0 ? Number(ttlMs) : config.cacheTtlMs;

    let entries = this.store.get(teamId);
    if (!entries) {
      entries = [];
      this.store.set(teamId, entries);
    }

    // Bound memory per team (LRU-like FIFO eviction at 500 entries)
    if (entries.length >= 500) {
      entries.shift();
      this.stats.evictions += 1;
    }

    entries.push({
      id: crypto.randomUUID(),
      scopeKey,
      entities,
      embedding,
      response,
      modelServed,
      provider,
      expiresAt: now + effectiveTtl,
      hitCount: 0,
      createdAt: now,
    });
  }

  getMetrics() {
    const hitRate = this.stats.lookups > 0 ? this.stats.hits / this.stats.lookups : 0;
    let totalEntries = 0;
    for (const arr of this.store.values()) totalEntries += arr.length;
    return {
      ...this.stats,
      hitRate: Number((hitRate * 100).toFixed(2)),
      totalEntries,
      teamsCached: this.store.size,
      defaultThreshold: config.cacheThreshold,
    };
  }

  clearTeam(teamId) {
    if (teamId) this.store.delete(teamId);
    else this.store.clear();
  }
}
