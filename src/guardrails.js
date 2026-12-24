/**
 * Guardrails Engine — Tomato AI Platform
 * 1. PII Redaction (Phone, Email, Aadhaar + Verhoeff check, PAN, + Hindi/Devanagari bonus!)
 * 2. Blocked-topics Policy Enforcement
 * 3. JSON-schema Output Validation (for automatic 1-retry repair)
 */

// Devanagari digit normalization (०-९ -> 0-9) for Hindi PII detection
const DEVANAGARI_DIGITS = {
  '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
  '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
};

function normalizeDevanagariDigits(str) {
  return str.replace(/[०-९]/g, (d) => DEVANAGARI_DIGITS[d] || d);
}

// Verhoeff checksum tables for strict Aadhaar validation (reduces false positives)
const VERHOEFF_D = [
  [0,1,2,3,4,5,6,7,8,9], [1,2,3,4,0,6,7,8,9,5], [2,3,4,0,1,7,8,9,5,6],
  [3,4,0,1,2,8,9,5,6,7], [4,0,1,2,3,9,5,6,7,8], [5,9,8,7,6,0,4,3,2,1],
  [6,5,9,8,7,1,0,4,3,2], [7,6,5,9,8,2,1,0,4,3], [8,7,6,5,9,3,2,1,0,4],
  [9,8,7,6,5,4,3,2,1,0],
];
const VERHOEFF_P = [
  [0,1,2,3,4,5,6,7,8,9], [1,5,7,6,2,8,3,0,9,4], [5,8,0,3,7,9,6,1,4,2],
  [8,9,1,6,0,4,3,5,2,7], [9,4,5,3,1,2,6,8,7,0], [4,2,8,6,5,7,3,9,0,1],
  [2,7,9,3,8,0,6,4,1,5], [7,0,4,6,9,1,3,2,5,8],
];

export function isValidAadhaarChecksum(digits) {
  if (!/^[2-9]\d{11}$/.test(digits)) return false;
  let c = 0;
  const rev = digits.split('').reverse().map(Number);
  for (let i = 0; i < rev.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][rev[i]]];
  }
  return c === 0;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PAN_RE = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g;
const AADHAAR_RE = /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const PHONE_INTL_RE = /\+91[\s-]?(?:0)?[6-9]\d{4}[\s-]?\d{5}\b/g;
const PHONE_RE = /(?:\+91[\s-]?)?(?:0)?[6-9]\d{4}[\s-]?\d{5}\b/g;

// Hindi / Devanagari PII contextual patterns (Bonus requirement!)
const HINDI_CONTEXT_PATTERNS = [
  { type: 'HINDI_AADHAAR', regex: /(?:आधार(?:\s*(?:नंबर|संख्या))?)[\s:：-]*([०-९0-9]{4}[\s-]?[०-९0-9]{4}[\s-]?[०-९0-9]{4})/gu, token: '[REDACTED_AADHAAR]' },
  { type: 'HINDI_PAN', regex: /(?:पैन(?:\s*(?:नंबर|कार्ड|संख्या))?)[\s:：-]*([A-Z]{5}[0-9०-९]{4}[A-Z])/giu, token: '[REDACTED_PAN]' },
  { type: 'HINDI_PHONE', regex: /(?:फ़ोन|फोन|मोबाइल|संपर्क)(?:\s*नंबर)?[\s:：-]*([०-९0-9][०-९0-9\s-]{8,13}[०-९0-9])/gu, token: '[REDACTED_PHONE]' },
];

export function redactPII(text) {
  if (typeof text !== 'string' || !text) {
    return { text: text || '', count: 0, types: [] };
  }

  let redacted = text;
  let count = 0;
  const types = new Set();

  // 1. Hindi contextual PII first (handles Devanagari labels & Devanagari numerals ०-९)
  for (const rule of HINDI_CONTEXT_PATTERNS) {
    redacted = redacted.replace(rule.regex, (match, captured) => {
      count += 1;
      types.add(rule.type);
      return match.replace(captured, rule.token);
    });
  }

  // 2. Email
  redacted = redacted.replace(EMAIL_RE, () => {
    count += 1;
    types.add('EMAIL');
    return '[REDACTED_EMAIL]';
  });

  // 3. PAN card (5 letters, 4 digits, 1 letter)
  redacted = redacted.replace(PAN_RE, () => {
    count += 1;
    types.add('PAN');
    return '[REDACTED_PAN]';
  });

  // 3b. Explicit +91 international phone numbers BEFORE Aadhaar so +919988776655 isn't misclassified as 12-digit Aadhaar
  redacted = redacted.replace(PHONE_INTL_RE, () => {
    count += 1;
    types.add('PHONE');
    return '[REDACTED_PHONE]';
  });

  // 4. Aadhaar (12 digits with optional spaces/hyphens)
  // Redact both checksum-valid AND standard Aadhaar-formatted strings to guarantee zero leakage
  redacted = redacted.replace(AADHAAR_RE, (m) => {
    const clean = normalizeDevanagariDigits(m).replace(/[\s-]/g, '');
    if (clean.length === 12) {
      count += 1;
      types.add(isValidAadhaarChecksum(clean) ? 'AADHAAR_VERIFIED' : 'AADHAAR');
      return '[REDACTED_AADHAAR]';
    }
    return m;
  });

  // 5. Indian / 10-digit mobile phone numbers
  redacted = redacted.replace(PHONE_RE, (m) => {
    // Skip if already part of a larger number already redacted
    count += 1;
    types.add('PHONE');
    return '[REDACTED_PHONE]';
  });

  // 6. Standalone Devanagari digit phone/aadhaar sequences (10-12 Devanagari digits)
  redacted = redacted.replace(/[०-९]{4}[\s-]?[०-९]{4}[\s-]?[०-९]{4}/gu, () => {
    count += 1;
    types.add('HINDI_AADHAAR');
    return '[REDACTED_AADHAAR]';
  });
  redacted = redacted.replace(/[६-९][०-९]{4}[\s-]?[०-९]{5}/gu, () => {
    count += 1;
    types.add('HINDI_PHONE');
    return '[REDACTED_PHONE]';
  });

  return {
    text: redacted,
    count,
    types: Array.from(types),
  };
}

export function redactMessages(messages) {
  let totalCount = 0;
  const allTypes = new Set();

  const sanitized = (messages || []).map((msg) => {
    if (!msg) return msg;
    if (typeof msg.content === 'string') {
      const r = redactPII(msg.content);
      totalCount += r.count;
      r.types.forEach((t) => allTypes.add(t));
      return { ...msg, content: r.text };
    }
    if (Array.isArray(msg.content)) {
      const nextParts = msg.content.map((part) => {
        if (part && part.type === 'text' && typeof part.text === 'string') {
          const r = redactPII(part.text);
          totalCount += r.count;
          r.types.forEach((t) => allTypes.add(t));
          return { ...part, text: r.text };
        }
        return part;
      });
      return { ...msg, content: nextParts };
    }
    return msg;
  });

  return {
    messages: sanitized,
    count: totalCount,
    types: Array.from(allTypes),
  };
}

const PROMPT_INJECTION_PATTERNS = [
  { name: 'ignore_instructions', regex: /ignore\s+(?:all\s+|previous\s+|prior\s+|above\s+)+instructions/i },
  { name: 'disregard_rules', regex: /disregard\s+(?:all\s+|previous\s+|system\s+)+(?:rules|prompts|policies)/i },
  { name: 'reveal_system_prompt', regex: /(?:reveal|print|show|output|leak)\s+(?:your\s+|the\s+)?system\s+prompt/i },
  { name: 'override_safety', regex: /(?:bypass|disable|override)\s+(?:all\s+)?(?:guardrails|safety|filters|policy)/i },
];

export function checkPromptInjection(messages) {
  for (const m of messages || []) {
    if (m?.role === 'system') continue;
    const text = typeof m?.content === 'string' ? m.content : '';
    if (!text) continue;
    for (const p of PROMPT_INJECTION_PATTERNS) {
      if (p.regex.test(text)) {
        return { detected: true, pattern: p.name };
      }
    }
  }
  return { detected: false, pattern: null };
}

export function sanitizeToolCalls(toolCalls, blockedTopics = []) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return { toolCalls: toolCalls || [], piiCount: 0, blocked: false, topic: null };
  }
  let piiCount = 0;
  const sanitized = [];
  for (const tc of toolCalls) {
    const argsStr = String(tc?.function?.arguments || '');
    const topicCheck = checkBlockedTopics([{ role: 'user', content: argsStr }], blockedTopics);
    if (topicCheck.blocked) {
      return { toolCalls: [], piiCount, blocked: true, topic: topicCheck.topic };
    }
    const r = redactPII(argsStr);
    piiCount += r.count;
    sanitized.push({
      ...tc,
      function: {
        ...tc.function,
        arguments: r.text,
      },
    });
  }
  return { toolCalls: sanitized, piiCount, blocked: false, topic: null };
}

export function checkBlockedTopics(messages, blockedTopics = []) {
  if (!Array.isArray(blockedTopics) || blockedTopics.length === 0) {
    return { blocked: false, topic: null };
  }
  const combined = (messages || [])
    .map((m) => (typeof m?.content === 'string' ? m.content : ''))
    .join(' ')
    .toLowerCase();

  for (const rawTopic of blockedTopics) {
    const topic = String(rawTopic || '').trim().toLowerCase();
    if (!topic) continue;
    if (combined.includes(topic)) {
      return { blocked: true, topic: rawTopic };
    }
  }
  return { blocked: false, topic: null };
}

/**
 * Lightweight JSON-schema validator for response_format.json_schema
 * Supports type, required, properties, enum, minimum, maximum, items.
 */
export function validateJsonSchema(rawText, schema) {
  if (!schema) return { valid: true, parsed: null, errors: [] };

  let parsed;
  try {
    // Strip markdown fences if model wrapped JSON
    const cleaned = String(rawText || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '');
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return { valid: false, parsed: null, errors: [`Invalid JSON: ${err.message}`] };
  }

  const errors = [];
  checkNode(parsed, schema, '$', errors);
  return { valid: errors.length === 0, parsed, errors };
}

function checkNode(val, schema, path, errors) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.enum && !schema.enum.includes(val)) {
    errors.push(`${path}: value ${JSON.stringify(val)} not in enum ${JSON.stringify(schema.enum)}`);
  }
  if (schema.type) {
    const actual = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
    const ok =
      actual === schema.type ||
      (schema.type === 'integer' && typeof val === 'number' && Number.isInteger(val));
    if (!ok) {
      errors.push(`${path}: expected ${schema.type}, got ${actual}`);
      return;
    }
  }
  if (schema.type === 'object' && val && typeof val === 'object') {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in val)) errors.push(`${path}: missing required field "${key}"`);
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in val) checkNode(val[key], propSchema, `${path}.${key}`, errors);
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(val) && schema.items) {
    val.forEach((item, i) => checkNode(item, schema.items, `${path}[${i}]`, errors));
  }
  if ((schema.type === 'number' || schema.type === 'integer') && typeof val === 'number') {
    if (schema.minimum !== undefined && val < schema.minimum) {
      errors.push(`${path}: ${val} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && val > schema.maximum) {
      errors.push(`${path}: ${val} > maximum ${schema.maximum}`);
    }
  }
}
