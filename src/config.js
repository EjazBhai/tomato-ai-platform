import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

// Zero-dependency .env loader (does not overwrite existing environment variables)
(function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
})();

const nodeEnv = (process.env.NODE_ENV || 'development').toLowerCase();
const isProduction = nodeEnv === 'production';

export const config = {
  nodeEnv,
  isProduction,
  port: Number(process.env.PORT || 3000),
  controlPlanePort: Number(process.env.CONTROL_PLANE_PORT || 3001),
  dbPath: process.env.DATABASE_PATH || path.join(ROOT_DIR, 'data', 'tomato.db'),
  ordersDbPath: process.env.ORDERS_DB_PATH || path.join(ROOT_DIR, 'data', 'orders.db'),
  // Eval hooks default to false in production unless explicitly enabled
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS ?? (isProduction ? 'false' : 'false')).toLowerCase() === 'true',
  // Simulated providers allowed only in explicit dev/test mode
  allowSimulatedProviders:
    process.env.FORCE_SIMULATED_PROVIDERS === 'true' ||
    process.env.ALLOW_SIMULATED_PROVIDERS === 'true' ||
    (!isProduction && process.env.ALLOW_SIMULATED_PROVIDERS !== 'false'),
  seedDemoData:
    process.env.SEED_DEMO_DATA === 'true' ||
    (!isProduction && process.env.SEED_DEMO_DATA !== 'false'),
  adminApiKey: process.env.ADMIN_API_KEY || '',

  cacheEnabled: (process.env.CACHE_ENABLED ?? 'true').toLowerCase() === 'true',
  cacheThreshold: Number(process.env.CACHE_SIMILARITY_THRESHOLD || 0.94),
  cacheTtlMs: Number(process.env.CACHE_TTL_SECONDS || 3600) * 1000,

  cbFailureThreshold: Number(process.env.CB_FAILURE_THRESHOLD || 3),
  cbCooldownMs: Number(process.env.CB_COOLDOWN_MS || 15000),
  cbTimeoutMs: Number(process.env.CB_TIMEOUT_MS || 8000),

  maxRetries: Number(process.env.MAX_RETRIES || 2),
  baseBackoffMs: Number(process.env.BASE_BACKOFF_MS || 30),

  providers: {
    openaiApiKey: process.env.OPENAI_API_KEY || '',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    groqApiKey: process.env.GROQ_API_KEY || '',
  },
};

// INR pricing per 1,000 tokens (input / output)
export const PROVIDER_CATALOG = [
  {
    name: 'gemini',
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    upstreamModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    costInPer1kInr: 0.025,
    costOutPer1kInr: 0.075,
    baseLatencyMs: 18,
    qualityScore: 0.88,
    speedScore: 0.96,
    supportsTools: true,
    supportsStreaming: true,
  },
  {
    name: 'openai',
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    upstreamModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    displayName: 'GPT-4o Mini',
    costInPer1kInr: 0.013,
    costOutPer1kInr: 0.052,
    baseLatencyMs: 24,
    qualityScore: 0.85,
    speedScore: 0.91,
    supportsTools: true,
    supportsStreaming: true,
  },
  {
    name: 'anthropic',
    model: process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet',
    upstreamModel: process.env.ANTHROPIC_UPSTREAM_MODEL || 'claude-3-5-sonnet-20241022',
    displayName: 'Claude 3.5 Sonnet',
    costInPer1kInr: 0.25,
    costOutPer1kInr: 1.25,
    baseLatencyMs: 36,
    qualityScore: 0.97,
    speedScore: 0.78,
    supportsTools: true,
    supportsStreaming: true,
  },
  {
    name: 'groq',
    model: 'llama-3.3-70b',
    upstreamModel: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    displayName: 'Llama 3.3 70B (Groq)',
    costInPer1kInr: 0.049,
    costOutPer1kInr: 0.066,
    baseLatencyMs: 12,
    qualityScore: 0.84,
    speedScore: 0.99,
    supportsTools: true,
    supportsStreaming: true,
  },
];

export const KNOWN_MODELS = new Map(PROVIDER_CATALOG.map((p) => [p.model, p]));
export const PROVIDERS_BY_NAME = new Map(PROVIDER_CATALOG.map((p) => [p.name, p]));
