import { PROVIDER_CATALOG, KNOWN_MODELS } from './config.js';

/**
 * Policy Router — Grounded in RouteLLM (LMSYS/Berkeley, 2024) & FrugalGPT (Stanford, 2023).
 *
 * Policies:
 * - cheapest: sort by blended ₹ cost/1k ascending
 * - fastest: sort by latency / speedScore descending
 * - best_quality: sort by qualityScore descending
 * - auto: lightweight complexity classifier chooses cheapest for simple queries,
 *         fastest/balanced for medium, best_quality for complex reasoning/code/JSON tasks.
 */

export function estimateQueryComplexity(messages, tools) {
  if (Array.isArray(tools) && tools.length > 0) return 'medium';
  const text = (messages || [])
    .map((m) => (typeof m?.content === 'string' ? m.content : ''))
    .join(' ');
  const len = text.length;
  const complexSignals = /(analyz|architect|debug|refund policy|compare|trade-?off|legal|contract|multi-step|proof|json schema)/i;
  if (len > 900 || complexSignals.test(text)) return 'high';
  if (len > 250) return 'medium';
  return 'low';
}

export function selectProviderChain({ modelRequested, team, messages, tools, circuitBreaker, chaosFailProvider }) {
  const requested = String(modelRequested || 'auto').trim();
  const teamPolicy = team?.policy || 'cheapest';

  // A/B Routing (Bonus!): if team has ab_config = { variants: [{ name, policy, weight }] }
  let effectivePolicy = teamPolicy;
  let abVariant = null;
  if (team?.ab_config && Array.isArray(team.ab_config.variants) && team.ab_config.variants.length > 0) {
    const r = Math.random();
    let acc = 0;
    for (const v of team.ab_config.variants) {
      acc += Number(v.weight || 0);
      if (r <= acc) {
        effectivePolicy = v.policy || teamPolicy;
        abVariant = v.name || effectivePolicy;
        break;
      }
    }
  }

  let candidates = [...PROVIDER_CATALOG];

  // If caller explicitly names a known model, put that provider first, then fallback by policy
  const exact = KNOWN_MODELS.get(requested);
  if (exact) {
    const rest = sortByPolicy(
      candidates.filter((p) => p.name !== exact.name),
      effectivePolicy
    );
    candidates = [exact, ...rest];
  } else {
    // Unknown model name (including "auto") routes strictly by team policy + complexity
    if (effectivePolicy === 'auto') {
      const complexity = estimateQueryComplexity(messages, tools);
      const mappedPolicy = complexity === 'high' ? 'best_quality' : complexity === 'medium' ? 'fastest' : 'cheapest';
      candidates = sortByPolicy(candidates, mappedPolicy);
      effectivePolicy = `auto→${mappedPolicy}`;
    } else {
      candidates = sortByPolicy(candidates, effectivePolicy);
    }
  }

  // Respect circuit breaker OPEN state (deprioritize open breakers, keep as last resort only if all open)
  const healthy = [];
  const open = [];
  for (const p of candidates) {
    if (chaosFailProvider && p.name === chaosFailProvider) {
      // Keep it at front so the chaos attempt explicitly records fallback_from and failover event
      healthy.push(p);
    } else if (circuitBreaker && !circuitBreaker.canRequest(p.name)) {
      open.push(p);
    } else {
      healthy.push(p);
    }
  }

  return {
    chain: healthy.length > 0 ? [...healthy, ...open] : open,
    policyUsed: effectivePolicy,
    abVariant,
  };
}

function sortByPolicy(list, policy) {
  const copy = [...list];
  switch (policy) {
    case 'fastest':
      return copy.sort((a, b) => b.speedScore - a.speedScore || a.baseLatencyMs - b.baseLatencyMs);
    case 'best_quality':
    case 'quality':
      return copy.sort((a, b) => b.qualityScore - a.qualityScore);
    case 'cheapest':
    default:
      return copy.sort((a, b) => (a.costInPer1kInr + a.costOutPer1kInr) - (b.costInPer1kInr + b.costOutPer1kInr));
  }
}

export function calculateCostInr(providerSpec, promptTokens, completionTokens) {
  const inCost = (promptTokens / 1000) * (providerSpec.costInPer1kInr || 0.02);
  const outCost = (completionTokens / 1000) * (providerSpec.costOutPer1kInr || 0.06);
  return Number((inCost + outCost).toFixed(6));
}
