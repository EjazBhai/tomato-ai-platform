import crypto from 'node:crypto';
import { config, KNOWN_MODELS } from './config.js';
import {
  lookupKey,
  reserveTeamBudget,
  reconcileTeamBudget,
  releaseTeamBudget,
  getPromotedPrompt,
} from './db.js';
import {
  redactMessages,
  redactPII,
  checkBlockedTopics,
  checkPromptInjection,
  sanitizeToolCalls,
  validateJsonSchema,
} from './guardrails.js';
import { selectProviderChain, calculateCostInr } from './router.js';
import { callProvider, callProviderStream, estimateTokens, isRetryableError } from './providers.js';

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function parseChaosHeader(headerVal) {
  if (!headerVal) return null;
  const m = String(headerVal).match(/fail-provider\s*=\s*([a-zA-Z0-9_-]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function renderTemplate(template, vars = {}) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) =>
    vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`
  );
}

function emitSSEFromCompletion(res, completion, extraHeaders = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...extraHeaders,
  });

  const choice = completion.choices?.[0];
  const msg = choice?.message || {};
  const id = completion.id || `chatcmpl-${crypto.randomBytes(6).toString('hex')}`;
  const created = completion.created || Math.floor(Date.now() / 1000);
  const model = completion.model;

  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: msg.tool_calls.map((tc, idx) => ({ index: idx, ...tc })),
          },
          finish_reason: null,
        },
      ],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  } else {
    const text = String(msg.content || '');
    const step = Math.max(8, Math.ceil(text.length / 6));
    let sentRole = false;
    for (let i = 0; i < text.length; i += step) {
      const piece = text.slice(i, i + step);
      const delta = sentRole ? { content: piece } : { role: 'assistant', content: piece };
      sentRole = true;
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  }

  const finalChunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: choice?.finish_reason || 'stop' }],
    usage: completion.usage,
  };
  res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

export function createGatewayHandler({ db, rateLimiter, circuitBreaker, semanticCache, tracePipeline }) {
  return async function handleChatCompletions(req, res, body) {
    const reqStart = performance.now();
    const requestId = `req_${crypto.randomBytes(6).toString('hex')}`;

    // 1. Auth via Authorization: Bearer <key>
    const authHeader = req.headers['authorization'] || '';
    const rawKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!rawKey) {
      return sendJson(res, 401, {
        error: { message: 'Missing Authorization: Bearer <api_key> header', type: 'authentication_error' },
      });
    }

    const keyCtx = lookupKey(db, rawKey);
    if (!keyCtx) {
      return sendJson(res, 401, {
        error: { message: 'Invalid or revoked API key', type: 'authentication_error' },
      });
    }

    const { team, keyHash, rpmOverride } = keyCtx;

    // 1b. Input validation
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      return sendJson(res, 400, {
        error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' },
      });
    }
    if (body.temperature !== undefined && (Number.isNaN(Number(body.temperature)) || Number(body.temperature) < 0 || Number(body.temperature) > 2)) {
      return sendJson(res, 400, {
        error: { message: 'temperature must be between 0 and 2', type: 'invalid_request_error' },
      });
    }
    if (body.max_tokens !== undefined && (!Number.isInteger(Number(body.max_tokens)) || Number(body.max_tokens) <= 0)) {
      return sendJson(res, 400, {
        error: { message: 'max_tokens must be a positive integer', type: 'invalid_request_error' },
      });
    }

    const modelRequested = body?.model || 'auto';
    const isStream = Boolean(body?.stream);
    let messages = body.messages;
    const chaosFailProvider = parseChaosHeader(req.headers['x-tomato-chaos']);

    // 1c. Optional Promoted Prompt Registry Injection (M6)
    let promptKey = 'none';
    const promptName = body?.prompt_name || req.headers['x-tomato-prompt'];
    if (promptName) {
      const promoted = getPromotedPrompt(db, String(promptName).trim());
      if (!promoted) {
        return sendJson(res, 404, {
          error: { message: `No promoted prompt found for "${promptName}"`, type: 'invalid_request_error' },
        });
      }
      const rendered = renderTemplate(promoted.template, body.prompt_variables || {});
      messages = [{ role: 'system', content: rendered }, ...messages];
      promptKey = `${promoted.name}:v${promoted.version}`;
    }

    // 2. Per-key RPM Rate Limiting (Redis-backed when REDIS_URL is set, safe local fallback)
    const rpmLimit = rpmOverride ?? team.rpm;
    const rl = await rateLimiter.checkAsync(keyHash, rpmLimit);
    if (!rl.allowed) {
      tracePipeline.enqueue({
        request_id: requestId, team_id: team.id, team_name: team.name,
        model_requested: modelRequested, status_code: 429,
        error: `Rate limit exceeded (${rpmLimit} RPM)`,
        latency_ms: performance.now() - reqStart, gateway_overhead_ms: performance.now() - reqStart,
      });
      return sendJson(
        res,
        429,
        {
          error: {
            message: `Rate limit exceeded: ${rpmLimit} requests per minute. Retry after ${rl.retryAfterSec}s.`,
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
          },
        },
        {
          'retry-after': String(rl.retryAfterSec),
          'x-ratelimit-limit': String(rl.limit),
          'x-ratelimit-remaining': '0',
        }
      );
    }

    // 3. Blocked Topics & Prompt Injection Guardrails
    const topicCheck = checkBlockedTopics(messages, team.blocked_topics);
    if (topicCheck.blocked) {
      tracePipeline.enqueue({
        request_id: requestId, team_id: team.id, team_name: team.name,
        model_requested: modelRequested, guardrail_blocked: true, status_code: 400,
        error: `Blocked topic detected: ${topicCheck.topic}`,
        latency_ms: performance.now() - reqStart, gateway_overhead_ms: performance.now() - reqStart,
      });
      return sendJson(res, 400, {
        error: {
          message: `Request blocked by team content policy (topic: "${topicCheck.topic}")`,
          type: 'guardrail_error',
          code: 'blocked_topic',
        },
      });
    }

    const injCheck = checkPromptInjection(messages);
    if (injCheck.detected) {
      tracePipeline.enqueue({
        request_id: requestId, team_id: team.id, team_name: team.name,
        model_requested: modelRequested, guardrail_blocked: true, status_code: 400,
        error: `Prompt injection detected: ${injCheck.pattern}`,
        latency_ms: performance.now() - reqStart, gateway_overhead_ms: performance.now() - reqStart,
      });
      return sendJson(res, 400, {
        error: {
          message: `Request blocked by prompt-injection guardrail (${injCheck.pattern})`,
          type: 'guardrail_error',
          code: 'prompt_injection_detected',
        },
      });
    }

    // 4. PII Redaction BEFORE provider & BEFORE logs (Phone, Email, Aadhaar, PAN, Hindi/Devanagari)
    const redacted = redactMessages(messages);
    const sanitizedBody = { ...body, messages: redacted.messages };
    const promptPreview = redacted.messages
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join(' | ');

    const scopeOpts = {
      policy: team.policy,
      temperature: body.temperature,
      maxTokens: body.max_tokens,
      topP: body.top_p,
      promptKey,
    };

    // 5. Team-Isolated Semantic Cache Lookup
    const cacheable = semanticCache.isCacheable({ ...sanitizedBody, headers: req.headers });
    if (cacheable && !chaosFailProvider) {
      const hit = semanticCache.lookup({
        teamId: team.id,
        messages: redacted.messages,
        modelRequested,
        responseFormat: body.response_format,
        threshold: team.cache_threshold,
        ttlMs: (team.cache_ttl_seconds || 3600) * 1000,
        scopeOpts,
      });

      if (hit) {
        const totalMs = Number((performance.now() - reqStart).toFixed(2));
        const headers = {
          'x-tomato-cache': 'HIT',
          'x-tomato-cache-similarity': String(hit.similarity),
          'x-tomato-provider': hit.provider,
          'x-tomato-request-id': requestId,
        };
        tracePipeline.enqueue({
          request_id: requestId, team_id: team.id, team_name: team.name,
          model_requested: modelRequested, model_served: hit.modelServed, provider: hit.provider,
          route_policy: team.policy, prompt_tokens: hit.response.usage?.prompt_tokens || 0,
          completion_tokens: hit.response.usage?.completion_tokens || 0,
          total_tokens: hit.response.usage?.total_tokens || 0,
          cost_inr: 0, latency_ms: totalMs, gateway_overhead_ms: totalMs,
          cache_hit: true, stream: isStream, pii_redacted_count: redacted.count,
          pii_types: redacted.types, status_code: 200, usage_reconciled: true,
          prompt_preview: promptPreview,
          response_preview: hit.response.choices?.[0]?.message?.content || '',
        });

        if (isStream) {
          return emitSSEFromCompletion(res, hit.response, headers);
        }
        return sendJson(res, 200, hit.response, headers);
      }
    }

    // 6. Policy Routing (cheapest / fastest / best_quality / auto / A-B)
    const { chain, policyUsed, abVariant } = selectProviderChain({
      modelRequested,
      team,
      messages: redacted.messages,
      tools: body.tools,
      circuitBreaker,
      chaosFailProvider,
    });

    // 7. Atomic INR & Token Budget Reservation (prevents concurrent overspend)
    const estPromptTokens = estimateTokens(promptPreview || JSON.stringify(redacted.messages));
    const estOutTokens = Math.min(Number(body.max_tokens || 256), 512);
    const estCostInr = calculateCostInr(chain[0], estPromptTokens, estOutTokens);
    const reservation = reserveTeamBudget(db, team.id, estCostInr, estPromptTokens + estOutTokens);

    if (!reservation.reserved) {
      tracePipeline.enqueue({
        request_id: requestId, team_id: team.id, team_name: team.name,
        model_requested: modelRequested, status_code: 429,
        error: reservation.reason,
        latency_ms: performance.now() - reqStart, gateway_overhead_ms: performance.now() - reqStart,
      });
      return sendJson(res, 429, {
        error: {
          message: reservation.reason,
          type: 'insufficient_quota',
          code: reservation.code,
        },
      });
    }

    let budgetFinalized = false;
    const jsonSchema = body?.response_format?.json_schema?.schema;
    const useIncrementalStream = isStream && !jsonSchema;

    // Client disconnect propagation
    let clientDisconnected = false;
    let activeAbort = null;
    const onClientClose = () => {
      clientDisconnected = true;
      if (activeAbort) activeAbort.abort();
    };
    req.on('close', onClientClose);

    try {
      // 8. Execute with Retries, Backoff, Circuit Breaker & Automatic Failover
      let completion = null;
      let servedBy = null;
      let fallbackUsed = false;
      let fallbackFrom = null;
      let providerTimeMs = 0;
      let lastError = null;
      let streamHeadersSent = false;
      let isRealStream = false;

      for (let idx = 0; idx < chain.length; idx++) {
        if (clientDisconnected) break;
        const candidate = chain[idx];
        const isChaosHit = chaosFailProvider === candidate.name;
        const attempts = isChaosHit ? 1 : config.maxRetries;

        for (let attempt = 1; attempt <= attempts; attempt++) {
          if (clientDisconnected) break;
          try {
            if (isChaosHit) {
              const err = new Error(`Chaos injected failure for provider "${candidate.name}"`);
              err.status = 503;
              err.isChaos = true;
              throw err;
            }

            const ac = new AbortController();
            activeAbort = ac;
            const timer = setTimeout(() => ac.abort(), config.cbTimeoutMs);
            const pStart = performance.now();

            try {
              if (useIncrementalStream) {
                const streamResult = await callProviderStream({
                  providerSpec: candidate,
                  body: sanitizedBody,
                  signal: ac.signal,
                  onChunk: (chunk) => {
                    if (clientDisconnected || res.writableEnded) return;
                    if (!streamHeadersSent) {
                      streamHeadersSent = true;
                      const hdrs = {
                        'content-type': 'text/event-stream; charset=utf-8',
                        'cache-control': 'no-cache, no-transform',
                        connection: 'keep-alive',
                        'x-accel-buffering': 'no',
                        'x-tomato-request-id': requestId,
                        'x-tomato-provider': candidate.name,
                        'x-tomato-model': candidate.model,
                        'x-tomato-policy': policyUsed,
                        'x-tomato-cache': 'MISS',
                        'x-tomato-fallback': idx > 0 ? 'true' : 'false',
                        'x-tomato-pii-redacted': String(redacted.count),
                        'x-ratelimit-limit': String(rl.limit),
                        'x-ratelimit-remaining': String(rl.remaining),
                      };
                      if (fallbackFrom) hdrs['x-tomato-fallback-from'] = fallbackFrom;
                      res.writeHead(200, hdrs);
                    }
                    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
                  },
                });
                completion = streamResult.completion;
                isRealStream = streamResult.isRealStream;
              } else {
                completion = await callProvider({ providerSpec: candidate, body: sanitizedBody, signal: ac.signal });
              }
            } finally {
              clearTimeout(timer);
              activeAbort = null;
              providerTimeMs += performance.now() - pStart;
            }

            circuitBreaker.recordSuccess(candidate.name);
            servedBy = candidate;
            if (idx > 0) fallbackUsed = true;
            break;
          } catch (err) {
            lastError = err;
            circuitBreaker.recordFailure(candidate.name, { isChaos: Boolean(err.isChaos) });
            if (!fallbackFrom) fallbackFrom = candidate.name;

            // If headers were already flushed mid-stream, cannot fail over cleanly — terminate SSE with error frame
            if (streamHeadersSent) {
              if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify({ error: { message: err.message, type: 'stream_error' } })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
              }
              releaseTeamBudget(db, team.id, reservation.reservedInr, reservation.reservedTokens);
              budgetFinalized = true;
              return;
            }

            if (attempt < attempts && isRetryableError(err) && !clientDisconnected) {
              const maxDelay = config.baseBackoffMs * Math.pow(2, attempt - 1);
              await sleep(Math.random() * maxDelay);
            } else {
              break; // Non-retryable error (400/401/403/404) or chaos -> fail over to next provider immediately
            }
          }
        }
        if (completion) break;
      }

      if (clientDisconnected && !completion) {
        releaseTeamBudget(db, team.id, reservation.reservedInr, reservation.reservedTokens);
        budgetFinalized = true;
        return;
      }

      if (!completion || !servedBy) {
        releaseTeamBudget(db, team.id, reservation.reservedInr, reservation.reservedTokens);
        budgetFinalized = true;
        const totalMs = Number((performance.now() - reqStart).toFixed(2));
        tracePipeline.enqueue({
          request_id: requestId, team_id: team.id, team_name: team.name,
          model_requested: modelRequested, route_policy: policyUsed,
          fallback_used: true, fallback_from: fallbackFrom,
          latency_ms: totalMs, gateway_overhead_ms: Math.max(0, totalMs - providerTimeMs),
          pii_redacted_count: redacted.count, pii_types: redacted.types,
          status_code: 502, error: lastError?.message || 'All providers failed',
        });
        return sendJson(res, 502, {
          error: {
            message: `All LLM providers failed: ${lastError?.message || 'unknown error'}`,
            type: 'upstream_error',
          },
        });
      }

      // 9. JSON-Schema Output Validation with 1 Automatic Repair Retry
      let schemaRepaired = false;
      if (jsonSchema && !completion.choices?.[0]?.message?.tool_calls) {
        const rawOut = completion.choices?.[0]?.message?.content || '';
        const check = validateJsonSchema(rawOut, jsonSchema);
        if (!check.valid) {
          const repairMessages = redactMessages([
            ...sanitizedBody.messages,
            { role: 'assistant', content: rawOut },
            {
              role: 'user',
              content: `SCHEMA_VALIDATION_ERROR: Output failed JSON schema validation (${check.errors.join('; ')}). Return ONLY valid JSON matching the schema.`,
            },
          ]).messages;
          const pStart = performance.now();
          const repaired = await callProvider({
            providerSpec: servedBy,
            body: { ...sanitizedBody, messages: repairMessages },
          });
          providerTimeMs += performance.now() - pStart;
          const recheck = validateJsonSchema(repaired.choices?.[0]?.message?.content || '', jsonSchema);
          if (!recheck.valid) {
            releaseTeamBudget(db, team.id, reservation.reservedInr, reservation.reservedTokens);
            budgetFinalized = true;
            return sendJson(res, 502, {
              error: {
                message: `Output failed JSON schema validation after repair retry: ${recheck.errors.join('; ')}`,
                type: 'schema_validation_error',
              },
            });
          }
          completion = repaired;
          schemaRepaired = true;
        }
      }

      // 9b. Sanitize tool call arguments (PII + blocked topics)
      let toolCalls = completion.choices?.[0]?.message?.tool_calls || [];
      if (toolCalls.length > 0) {
        const tcCheck = sanitizeToolCalls(toolCalls, team.blocked_topics);
        if (tcCheck.blocked) {
          releaseTeamBudget(db, team.id, reservation.reservedInr, reservation.reservedTokens);
          budgetFinalized = true;
          return sendJson(res, 400, {
            error: {
              message: `Tool call blocked by team content policy (topic: "${tcCheck.topic}")`,
              type: 'guardrail_error',
              code: 'blocked_topic',
            },
          });
        }
        toolCalls = tcCheck.toolCalls;
        completion.choices[0].message.tool_calls = toolCalls;
      }

      // 10. Usage & Cost Accounting (INR) — Reconcile Atomic Reservation
      const promptTokens = completion.usage?.prompt_tokens || 0;
      const completionTokens = completion.usage?.completion_tokens || 0;
      const totalTokens = completion.usage?.total_tokens || promptTokens + completionTokens;
      const costInr = calculateCostInr(servedBy, promptTokens, completionTokens);
      reconcileTeamBudget(db, team.id, costInr, totalTokens, reservation.reservedInr, reservation.reservedTokens);
      budgetFinalized = true;

      // 11. Populate Semantic Cache on non-tool successful responses
      if (cacheable && toolCalls.length === 0) {
        semanticCache.set({
          teamId: team.id,
          messages: redacted.messages,
          modelRequested,
          responseFormat: body.response_format,
          response: completion,
          modelServed: servedBy.model,
          provider: servedBy.name,
          ttlMs: (team.cache_ttl_seconds || 3600) * 1000,
          scopeOpts,
        });
      }

      const totalMs = Number((performance.now() - reqStart).toFixed(2));
      const gatewayOverheadMs = Number(Math.max(0.1, totalMs - providerTimeMs).toFixed(2));

      // 12. Fire-and-forget Shadow Traffic (G3) — NEVER blocks client response
      if (team.shadow_model && KNOWN_MODELS.has(team.shadow_model) && team.shadow_model !== servedBy.model) {
        const shadowSpec = KNOWN_MODELS.get(team.shadow_model);
        setImmediate(async () => {
          try {
            const sStart = performance.now();
            const shadowComp = await callProvider({ providerSpec: shadowSpec, body: { ...sanitizedBody, model: shadowSpec.model } });
            const sLat = Number((performance.now() - sStart).toFixed(2));
            const sOut = shadowComp.choices?.[0]?.message?.content || '';
            tracePipeline.enqueue({
              request_id: `${requestId}_shadow`, team_id: team.id, team_name: team.name,
              model_requested: modelRequested, model_served: shadowSpec.model, provider: shadowSpec.name,
              route_policy: 'shadow', latency_ms: sLat, gateway_overhead_ms: 0,
              shadow_model: shadowSpec.model, shadow_latency_ms: sLat, status_code: 200,
              usage_reconciled: true,
              prompt_preview: '[shadow comparison]',
              response_preview: redactPII(sOut.slice(0, 200)).text,
            });
          } catch {
            // Shadow failures are intentionally swallowed
          }
        });
      }

      // 13. Send response headers & body (HOT PATH ENDS HERE)
      const responseHeaders = {
        'x-tomato-request-id': requestId,
        'x-tomato-provider': servedBy.name,
        'x-tomato-model': servedBy.model,
        'x-tomato-policy': policyUsed,
        'x-tomato-cache': 'MISS',
        'x-tomato-fallback': fallbackUsed ? 'true' : 'false',
        'x-tomato-pii-redacted': String(redacted.count),
        'x-tomato-cost-inr': String(costInr),
        'x-tomato-overhead-ms': String(gatewayOverheadMs),
        'x-tomato-stream-mode': isStream ? (isRealStream ? 'upstream' : 'simulated') : 'none',
        'x-ratelimit-limit': String(rl.limit),
        'x-ratelimit-remaining': String(rl.remaining),
      };
      if (fallbackFrom) responseHeaders['x-tomato-fallback-from'] = fallbackFrom;
      if (schemaRepaired) responseHeaders['x-tomato-schema-repaired'] = 'true';

      if (useIncrementalStream) {
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      } else if (isStream) {
        emitSSEFromCompletion(res, completion, responseHeaders);
      } else {
        sendJson(res, 200, completion, responseHeaders);
      }

      // 14. Async Trace Enqueue (Non-blocking — AFTER response is flushed)
      tracePipeline.enqueue({
        request_id: requestId,
        team_id: team.id,
        team_name: team.name,
        model_requested: modelRequested,
        model_served: servedBy.model,
        provider: servedBy.name,
        route_policy: policyUsed,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
        cost_inr: costInr,
        latency_ms: totalMs,
        gateway_overhead_ms: gatewayOverheadMs,
        cache_hit: false,
        fallback_used: fallbackUsed,
        fallback_from: fallbackFrom,
        stream: isStream,
        pii_redacted_count: redacted.count,
        pii_types: redacted.types,
        guardrail_blocked: false,
        schema_repaired: schemaRepaired,
        shadow_model: team.shadow_model || null,
        ab_variant: abVariant,
        status_code: 200,
        usage_reconciled: true,
        prompt_preview: promptPreview,
        response_preview: completion.choices?.[0]?.message?.content || (toolCalls.length ? `[${toolCalls.length} tool call(s)]` : ''),
        tool_calls_count: toolCalls.length,
      });
    } finally {
      req.off('close', onClientClose);
      if (!budgetFinalized) {
        releaseTeamBudget(db, team.id, reservation.reservedInr, reservation.reservedTokens);
      }
    }
  };
}
