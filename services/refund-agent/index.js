import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../../src/config.js';

/**
 * Reference App: Tomato Refund-Resolution Agent (M8)
 * ONLY talks to LLMs through the Tomato AI Platform Gateway (`POST /v1/chat/completions`).
 * Tools execute against a mock SQLite orders database.
 */

export function initOrdersDb(dbPath = config.ordersDbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      item TEXT NOT NULL,
      amount_inr REAL NOT NULL,
      status TEXT NOT NULL,
      delivered_late_minutes INTEGER NOT NULL DEFAULT 0,
      issue_reported TEXT NOT NULL,
      refund_status TEXT NOT NULL DEFAULT 'none'
    );
  `);

  const count = db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
  if (count === 0) {
    const ins = db.prepare(`
      INSERT INTO orders (order_id, customer_name, item, amount_inr, status, delivered_late_minutes, issue_reported, refund_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'none')
    `);
    ins.run('ORD-1001', 'Aarav Sharma', 'Margherita Pizza & Garlic Bread', 499, 'delivered', 12, 'box crushed and cold');
    ins.run('ORD-1002', 'Priya Nair', 'Paneer Tikka Biryani', 350, 'delivered', 0, 'changed my mind after delivery');
    ins.run('ORD-1003', 'Rohan Mehta', 'Masala Dosa Family Combo', 620, 'delivered', 55, 'late by 55 minutes and missing chutney');
    ins.run('ORD-1004', 'Ananya Das', 'Cold Coffee Pack (4)', 399, 'delivered', 5, 'spilled inside delivery bag');
  }
  return db;
}

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Look up an order from the Tomato orders database by order_id.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'issue_refund',
      description: 'Issue a refund for an eligible order in the Tomato orders database.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          amount_inr: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['order_id', 'amount_inr', 'reason'],
      },
    },
  },
];

export async function runRefundAgent({
  gatewayUrl = `http://localhost:${config.port}`,
  apiKey = process.env.TOMATO_API_KEY || (process.env.NODE_ENV !== 'production' ? 'tm_demo_support_key_001' : ''),
  userMessage = 'Hi, my order ORD-1001 arrived crushed and cold. My phone is 9876543210. Please help with a refund!',
  ordersDbPath,
} = {}) {
  if (!apiKey) {
    throw new Error('TOMATO_API_KEY is required in production mode');
  }
  const ordersDb = initOrdersDb(ordersDbPath);
  const messages = [
    { role: 'system', content: 'You are Tomato Refund Resolution Agent. Always verify orders via lookup_order before deciding.' },
    { role: 'user', content: userMessage },
  ];

  // Turn 1: Call Gateway with tools
  const r1 = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'auto', messages, tools: AGENT_TOOLS }),
  });
  if (!r1.ok) throw new Error(`Agent turn 1 failed: HTTP ${r1.status}`);
  const d1 = await r1.json();
  const assistantMsg = d1.choices?.[0]?.message;
  messages.push(assistantMsg);

  const toolResults = [];
  if (Array.isArray(assistantMsg?.tool_calls)) {
    for (const tc of assistantMsg.tool_calls) {
      const fn = tc.function?.name;
      const args = JSON.parse(tc.function?.arguments || '{}');
      let result = {};
      if (fn === 'lookup_order') {
        const row = ordersDb.prepare('SELECT * FROM orders WHERE order_id = ?').get(args.order_id);
        if (row) {
          result = row;
          // Auto-check refund eligibility & mark refunded if policy met
          const eligible = row.delivered_late_minutes > 45 || /crushed|cold|spilled|missing|damaged/i.test(row.issue_reported);
          if (eligible && row.refund_status === 'none') {
            ordersDb.prepare("UPDATE orders SET refund_status = 'refunded' WHERE order_id = ?").run(row.order_id);
            result.refund_action = 'issued_instant_refund';
          }
        } else {
          result = { error: 'Order not found' };
        }
      }
      toolResults.push({ tool: fn, args, result });
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
    }
  }

  // Turn 2: Final resolution via Gateway
  const r2 = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'auto', messages }),
  });
  if (!r2.ok) throw new Error(`Agent turn 2 failed: HTTP ${r2.status}`);
  const d2 = await r2.json();

  return {
    request_ids: [r1.headers.get('x-tomato-request-id'), r2.headers.get('x-tomato-request-id')],
    pii_redacted_turn1: Number(r1.headers.get('x-tomato-pii-redacted') || 0),
    provider_used: r2.headers.get('x-tomato-provider'),
    tool_results: toolResults,
    final_answer: d2.choices?.[0]?.message?.content || '',
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  runRefundAgent({ gatewayUrl: process.argv[2] || `http://localhost:${config.port}` })
    .then((res) => console.log('\n🤖 Tomato Refund Agent Result:\n', JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
