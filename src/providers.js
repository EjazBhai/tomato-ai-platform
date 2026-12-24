import crypto from 'node:crypto';
import { config } from './config.js';

/**
 * Multi-Provider Adapter Layer
 * Supports REAL upstream APIs (OpenAI, Gemini OpenAI-compat, Groq OpenAI-compat, Anthropic Messages API)
 * including genuine incremental upstream SSE streaming and AbortSignal cancellation.
 *
 * Simulated providers run ONLY in explicit development/test mode (config.allowSimulatedProviders).
 * In production mode (NODE_ENV=production), missing keys or upstream errors NEVER silently fall back to simulated responses.
 */

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

export function hasRealProviderKey(providerName) {
  switch (providerName) {
    case 'openai':
      return /^sk-[A-Za-z0-9]/.test(config.providers.openaiApiKey) && !config.providers.openaiApiKey.startsWith('sk-ant-');
    case 'anthropic':
      return config.providers.anthropicApiKey.startsWith('sk-ant-');
    case 'groq':
      return config.providers.groqApiKey.startsWith('gsk_');
    case 'gemini':
      return Boolean(config.providers.geminiApiKey);
    default:
      return false;
  }
}

export function isRetryableError(err) {
  if (!err) return false;
  if (err.isChaos) return false;
  if (err.isTimeout || err.name === 'AbortError' || err.code === 'ABORT_ERR') return true;
  if (typeof err.status === 'number') {
    if (err.status === 429) return true;
    if (err.status >= 500 && err.status < 600) return true;
    return false; // 400, 401, 403, 404, 422 are non-retryable on the same provider
  }
  const msg = String(err.message || '').toLowerCase();
  return /econnreset|etimedout|enotfound|econnrefused|fetch failed|network|socket/i.test(msg);
}

function normalizeAbortError(err) {
  if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
    const tErr = new Error('Upstream provider request timed out or was aborted');
    tErr.name = 'TimeoutError';
    tErr.status = 504;
    tErr.isTimeout = true;
    return tErr;
  }
  return err;
}

function extractLastUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user' && typeof messages[i]?.content === 'string') {
      return messages[i].content;
    }
  }
  return '';
}

function buildSimulatedResponseText(providerSpec, messages, responseFormat) {
  const userText = extractLastUserText(messages);
  const lower = userText.toLowerCase();

  if (responseFormat?.type === 'json_schema' || responseFormat?.json_schema) {
    const isRepairRetry = (messages || []).some(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('SCHEMA_VALIDATION_ERROR')
    );
    if (lower.includes('simulate_bad_json') && !isRepairRetry) {
      return 'Sure! Here is the result: {decision: approved, invalid_json';
    }
    const deny = /changed my mind|wrong dish myself|remorse|no reason/i.test(lower);
    const amountMatch = userText.match(/(?:₹|rs\.?|inr)\s*(\d+)/i);
    const amount = amountMatch ? Number(amountMatch[1]) : 499;
    return JSON.stringify({
      decision: deny ? 'deny' : 'approve',
      reason: deny
        ? 'Does not meet Tomato refund eligibility criteria (buyer preference change).'
        : 'Eligible under Tomato instant refund policy (quality/missing/delay issue).',
      refund_inr: deny ? 0 : amount,
    });
  }

  if (lower.includes('refund') || lower.includes('order')) {
    const deny = /changed my mind|wrong dish myself|remorse/i.test(lower);
    if (lower.includes('json')) {
      return JSON.stringify({
        decision: deny ? 'deny' : 'approve',
        reason: deny ? 'Buyer remorse is not eligible for refund.' : 'Order qualifies under Tomato policy.',
        refund_inr: deny ? 0 : 399,
      });
    }
    return deny
      ? `Based on Tomato policy (${providerSpec.displayName}), this order does not qualify for an automatic refund because it is a preference change after delivery.`
      : `Based on Tomato policy (${providerSpec.displayName}), this order qualifies for a full refund. Your request has been processed cleanly with PII protected.`;
  }

  return `[${providerSpec.displayName}] Response to: "${userText.slice(0, 120)}"`;
}

function buildSimulatedToolCall(messages, tools) {
  const userText = extractLastUserText(messages);
  const hasToolResult = (messages || []).some((m) => m.role === 'tool');
  if (hasToolResult || !Array.isArray(tools) || tools.length === 0) return null;

  const ordMatch = userText.match(/ORD-\d+/i);
  const orderId = ordMatch ? ordMatch[0].toUpperCase() : 'ORD-1001';

  const lookupTool = tools.find((t) => (t.function?.name || t.name) === 'lookup_order');
  if (lookupTool) {
    return [
      {
        id: `call_${crypto.randomBytes(6).toString('hex')}`,
        type: 'function',
        function: {
          name: 'lookup_order',
          arguments: JSON.stringify({ order_id: orderId }),
        },
      },
    ];
  }

  const firstTool = tools[0];
  const fnName = firstTool.function?.name || firstTool.name;
  return [
    {
      id: `call_${crypto.randomBytes(6).toString('hex')}`,
      type: 'function',
      function: {
        name: fnName,
        arguments: JSON.stringify({ query: userText.slice(0, 80) }),
      },
    },
  ];
}

function getEndpointConfig(providerName) {
  const endpoints = {
    openai: { url: 'https://api.openai.com/v1/chat/completions', key: config.providers.openaiApiKey },
    groq: { url: 'https://api.groq.com/openai/v1/chat/completions', key: config.providers.groqApiKey },
    gemini: {
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      key: config.providers.geminiApiKey,
    },
    anthropic: { url: 'https://api.anthropic.com/v1/messages', key: config.providers.anthropicApiKey },
  };
  return endpoints[providerName];
}

export async function callProvider({ providerSpec, body, signal }) {
  const useReal = hasRealProviderKey(providerSpec.name) && process.env.FORCE_SIMULATED_PROVIDERS !== 'true' && !body._forceSimulated;
  if (useReal) {
    try {
      return await callRealOpenAICompat({ providerSpec, body, signal });
    } catch (err) {
      throw normalizeAbortError(err);
    }
  }

  if (!config.allowSimulatedProviders) {
    const err = new Error(`Provider "${providerSpec.name}" has no valid API key configured in production mode`);
    err.status = 503;
    throw err;
  }

  return callSimulatedProvider({ providerSpec, body, signal });
}

/**
 * Genuine upstream SSE streaming (or simulated incremental SSE in dev/test mode).
 * Calls onChunk(openAiChunk) for every incremental chunk and returns the assembled completion object.
 */
export async function callProviderStream({ providerSpec, body, signal, onChunk }) {
  const useReal = hasRealProviderKey(providerSpec.name) && process.env.FORCE_SIMULATED_PROVIDERS !== 'true' && !body._forceSimulated;
  if (useReal) {
    try {
      return await callRealProviderStream({ providerSpec, body, signal, onChunk });
    } catch (err) {
      throw normalizeAbortError(err);
    }
  }

  if (!config.allowSimulatedProviders) {
    const err = new Error(`Provider "${providerSpec.name}" has no valid API key configured in production mode`);
    err.status = 503;
    throw err;
  }

  const comp = await callSimulatedProvider({ providerSpec, body, signal });
  const choice = comp.choices?.[0];
  const msg = choice?.message || {};
  const id = comp.id;
  const created = comp.created;
  const model = comp.model;

  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    onChunk({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: msg.tool_calls.map((tc, idx) => ({ index: idx, ...tc })) }, finish_reason: null }],
    });
  } else {
    const text = String(msg.content || '');
    const step = Math.max(8, Math.ceil(text.length / 6));
    let sentRole = false;
    for (let i = 0; i < text.length; i += step) {
      if (signal?.aborted) throw normalizeAbortError(new DOMException('Aborted', 'AbortError'));
      const piece = text.slice(i, i + step);
      onChunk({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: sentRole ? { content: piece } : { role: 'assistant', content: piece }, finish_reason: null }],
      });
      sentRole = true;
    }
  }
  onChunk({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: {}, finish_reason: choice?.finish_reason || 'stop' }],
    usage: comp.usage,
  });
  return { completion: comp, isRealStream: false };
}

async function callRealOpenAICompat({ providerSpec, body, signal }) {
  const target = getEndpointConfig(providerSpec.name);
  if (providerSpec.name === 'anthropic') {
    const systemMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
    const msgs = (body.messages || []).filter((m) => m.role !== 'system');
    const res = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': target.key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: body.max_tokens || 512,
        system: systemMsg,
        messages: msgs,
      }),
      signal,
    });
    if (!res.ok) {
      const err = new Error(`Anthropic HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const content = (data.content || []).map((c) => c.text || '').join('');
    return {
      id: data.id || `chatcmpl-${crypto.randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: providerSpec.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: data.usage?.input_tokens || 0,
        completion_tokens: data.usage?.output_tokens || 0,
        total_tokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0),
      },
    };
  }

  const cleanBody = { ...body };
  delete cleanBody._forceSimulated;
  delete cleanBody.prompt_name;
  delete cleanBody.prompt_variables;

  const res = await fetch(target.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.key}`,
    },
    body: JSON.stringify({
      ...cleanBody,
      model: providerSpec.upstreamModel || providerSpec.model,
      stream: false,
    }),
    signal,
  });

  if (!res.ok) {
    const err = new Error(`${providerSpec.name} HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function callRealProviderStream({ providerSpec, body, signal, onChunk }) {
  const target = getEndpointConfig(providerSpec.name);
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  let res;

  if (providerSpec.name === 'anthropic') {
    const systemMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
    const msgs = (body.messages || []).filter((m) => m.role !== 'system');
    res = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': target.key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: body.max_tokens || 512,
        system: systemMsg,
        messages: msgs,
        stream: true,
      }),
      signal,
    });
  } else {
    const cleanBody = { ...body };
    delete cleanBody._forceSimulated;
    delete cleanBody.prompt_name;
    delete cleanBody.prompt_variables;
    res = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${target.key}`,
      },
      body: JSON.stringify({
        ...cleanBody,
        model: providerSpec.upstreamModel || providerSpec.model,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal,
    });
  }

  if (!res.ok) {
    const err = new Error(`${providerSpec.name} stream HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (!res.body) {
    const err = new Error(`${providerSpec.name} stream returned empty body`);
    err.status = 502;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let contentAcc = '';
  let usage = null;
  let finishReason = 'stop';

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw normalizeAbortError(new DOMException('Aborted', 'AbortError'));
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        if (providerSpec.name === 'anthropic') {
          if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
            contentAcc += parsed.delta.text;
            onChunk({
              id, object: 'chat.completion.chunk', created, model: providerSpec.model,
              choices: [{ index: 0, delta: { content: parsed.delta.text }, finish_reason: null }],
            });
          } else if (parsed.type === 'message_delta' && parsed.usage) {
            usage = {
              prompt_tokens: parsed.usage.input_tokens || 0,
              completion_tokens: parsed.usage.output_tokens || 0,
              total_tokens: (parsed.usage.input_tokens || 0) + (parsed.usage.output_tokens || 0),
            };
          }
        } else {
          if (parsed.usage) usage = parsed.usage;
          const delta = parsed.choices?.[0]?.delta;
          if (delta?.content) contentAcc += delta.content;
          if (parsed.choices?.[0]?.finish_reason) finishReason = parsed.choices[0].finish_reason;
          onChunk({ ...parsed, model: providerSpec.model });
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  const promptText = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : '')).join(' ');
  const finalUsage = usage || {
    prompt_tokens: estimateTokens(promptText),
    completion_tokens: estimateTokens(contentAcc),
    total_tokens: estimateTokens(promptText) + estimateTokens(contentAcc),
  };

  return {
    isRealStream: true,
    completion: {
      id,
      object: 'chat.completion',
      created,
      model: providerSpec.model,
      choices: [{ index: 0, message: { role: 'assistant', content: contentAcc }, finish_reason: finishReason }],
      usage: finalUsage,
    },
  };
}

async function callSimulatedProvider({ providerSpec, body, signal }) {
  if (signal?.aborted) throw normalizeAbortError(new DOMException('Aborted', 'AbortError'));
  const simulatedMs = Math.min(8, Math.max(1, Math.round(providerSpec.baseLatencyMs / 6)));
  await new Promise((resolve, reject) => {
    const t = setTimeout(resolve, simulatedMs);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(normalizeAbortError(new DOMException('Aborted', 'AbortError')));
      }, { once: true });
    }
  });

  const promptText = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : '')).join(' ');
  const promptTokens = estimateTokens(promptText);

  const toolCalls = buildSimulatedToolCall(body.messages, body.tools);
  let message;
  let finishReason = 'stop';
  let completionTokens = 0;

  if (toolCalls) {
    message = { role: 'assistant', content: null, tool_calls: toolCalls };
    finishReason = 'tool_calls';
    completionTokens = estimateTokens(JSON.stringify(toolCalls));
  } else {
    const content = buildSimulatedResponseText(providerSpec, body.messages, body.response_format);
    message = { role: 'assistant', content };
    completionTokens = estimateTokens(content);
  }

  return {
    id: `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: providerSpec.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}
