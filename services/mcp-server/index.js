import readline from 'node:readline';
import { getDb, listTeams } from '../../src/db.js';

/**
 * Bonus: Tomato AI Platform MCP Server (Model Context Protocol over stdio JSON-RPC 2.0)
 * Enables AI assistants to query platform analytics:
 *   - "Which team spent the most yesterday?" -> top_spending_teams
 *   - "What is Customer Support's remaining budget?" -> get_team_budget_status
 *   - "Show recent gateway traces" -> list_recent_traces
 */

const db = getDb();

const TOOLS = [
  {
    name: 'top_spending_teams',
    description: 'Return teams ranked by INR spend in a given time window (e.g. yesterday, last_24h, all_time).',
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', enum: ['yesterday', 'last_24h', 'all_time'], default: 'yesterday' },
        limit: { type: 'integer', default: 5 },
      },
    },
  },
  {
    name: 'get_team_budget_status',
    description: 'Inspect budget_inr, spend_inr, utilization %, RPM limit, and active routing policy for all teams.',
    inputSchema: { type: 'object', properties: { team_id: { type: 'string' } } },
  },
  {
    name: 'list_recent_traces',
    description: 'List recent PII-scrubbed gateway traces with provider, latency, cost, cache_hit, and fallback info.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', default: 10 } } },
  },
];

function executeTool(name, args = {}) {
  if (name === 'top_spending_teams') {
    const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit || 5))));
    const window = args.window || 'all_time';
    if (!['yesterday', 'last_24h', 'all_time'].includes(window)) {
      throw new Error(`Invalid window "${window}"`);
    }
    let rows;
    if (window === 'yesterday' || window === 'last_24h') {
      const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
      rows = db.prepare(`
        SELECT team_id, COALESCE(team_name, team_id) AS team_name,
               COUNT(*) AS requests,
               ROUND(SUM(cost_inr), 4) AS spend_inr,
               SUM(total_tokens) AS total_tokens,
               SUM(cache_hit) AS cache_hits,
               SUM(fallback_used) AS fallbacks
        FROM traces
        WHERE created_at >= ?
        GROUP BY team_id
        ORDER BY spend_inr DESC
        LIMIT ?
      `).all(cutoff, limit);
    } else {
      rows = db.prepare(`
        SELECT team_id, COALESCE(team_name, team_id) AS team_name,
               COUNT(*) AS requests,
               ROUND(SUM(cost_inr), 4) AS spend_inr,
               SUM(total_tokens) AS total_tokens,
               SUM(cache_hit) AS cache_hits,
               SUM(fallback_used) AS fallbacks
        FROM traces
        GROUP BY team_id
        ORDER BY spend_inr DESC
        LIMIT ?
      `).all(limit);
    }
    return { window, top_team: rows[0] || null, teams: rows };
  }

  if (name === 'get_team_budget_status') {
    const teams = listTeams(db)
      .filter((t) => !args.team_id || t.id === args.team_id)
      .map((t) => ({
        id: t.id,
        name: t.name,
        policy: t.policy,
        rpm: t.rpm,
        spend_inr: Number(t.spend_inr.toFixed(4)),
        budget_inr: t.budget_inr,
        utilization_pct: Number(((t.spend_inr / Math.max(0.01, t.budget_inr)) * 100).toFixed(2)),
      }));
    return { teams };
  }

  if (name === 'list_recent_traces') {
    const limit = Math.min(50, Number(args.limit || 10));
    return {
      traces: db.prepare(`
        SELECT request_id, team_name, provider, model_served, route_policy, cost_inr, latency_ms,
               cache_hit, fallback_used, pii_redacted_count, status_code, created_at
        FROM traces ORDER BY created_at DESC LIMIT ?
      `).all(limit),
    };
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  const respondErr = (code, message) =>
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code, message } }) + '\n');

  if (req.method === 'initialize') {
    return respond({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'tomato-ai-platform-mcp', version: '1.0.0' },
    });
  }
  if (req.method === 'tools/list') {
    return respond({ tools: TOOLS });
  }
  if (req.method === 'tools/call') {
    try {
      const data = executeTool(req.params?.name, req.params?.arguments);
      return respond({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
    } catch (err) {
      return respondErr(-32000, err.message);
    }
  }
  if (req.id !== undefined) {
    respondErr(-32601, `Method not found: ${req.method}`);
  }
});
