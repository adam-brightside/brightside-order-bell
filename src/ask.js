// /bell ask: answers a teammate's question by letting Claude query the bell's own data, read-only.
// Tools: read-only SQL over four tables (never meta, which holds tokens, or the queue), and the stored
// weekly digests. Every number in the answer is checked against what the tools returned.

import Anthropic from '@anthropic-ai/sdk';
import { getBrief } from './brief.js';
import { unverifiedNumbers } from './digest.js';
import { localYmd } from './dashboard.js';

const ASK_MODEL = 'claude-sonnet-5-5';
const MAX_TURNS = 10;
const ROW_LIMIT = 200;
const TABLES = new Set(['orders', 'ad_spend', 'order_profiles', 'digest_history']);

const SYSTEM = `You are the growth analyst for On the Brightside, a small direct-to-consumer brand selling zero-sugar, zero-calorie "feel-good" canned drinks online (12- and 24-packs, a 4-pack sampler, and subscriptions through Skio). A teammate asked you a question in Slack. Answer it from the data, using the tools.

Data you can query with query_data (read-only SQL, SQLite dialect):
- orders: one row per online-store order the bell recorded. Columns: id, name (order number), created_at (ISO, UTC), local_date (YYYY-MM-DD, store time), total_cents, currency, items (JSON array of strings like "2× Guava Glow (12 Pack)"), landing_page, full_url, source, medium, campaign, content, term (from the visit's UTM tags; paid Meta is source 'meta' medium 'paid-social'), referrer, attribution_method, discount_codes (JSON array, or null when not recorded), discount_cents, tags (Shopify order tags; Skio subscription orders are tagged).
- ad_spend: platform ('meta', 'google' or 'vibe'), date (YYYY-MM-DD), campaign_id, campaign_name, spend_cents, impressions, clicks, platform_purchases and platform_revenue_cents (the platform's own claims, which overlap other channels), extra (JSON).
- order_profiles: OuterSignal profile per order: order_name (joins orders.name), age, gender, state, country, persona, occupation, order_count (1 = a new customer), total_spent_cents. Covers only some orders.
- digest_history: week_start, facts (the JSON the weekly digest used), commentary (the analysis posted that week).
Money columns are in cents. To compare, total or divide numbers, do it in SQL (SUM, ROUND, ...) and quote the result.

get_weekly_digest returns a stored weekly digest (its numbers and analysis), the latest if you don't give week_start.

Answer in plain language for a founder who isn't a data analyst:
- Lead with the direct answer in one or two sentences, then up to five bullets starting with "• " with the supporting figures, then, if useful, one recommendation.
- Use only numbers that appear in your tool results or the business brief, written as they appear there. Never do arithmetic in your head and never estimate.
- Say plainly when the data can't answer the question, or when a figure rests on one or two orders.
- Slack formatting only (*bold* for a few words at most). No tables, no headings, under about 250 words.`;

const TOOLS = [
  {
    name: 'query_data',
    description: 'Run one read-only SQL SELECT (SQLite) against the orders, ad_spend, order_profiles and digest_history tables. Returns up to 200 rows as JSON.',
    input_schema: {
      type: 'object',
      properties: { sql: { type: 'string', description: 'A single SELECT (or WITH ... SELECT) statement.' } },
      required: ['sql'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'get_weekly_digest',
    description: "Get a stored weekly digest: the numbers it was built from and the analysis that was posted. Omit week_start for the latest; the list of stored weeks is returned either way.",
    input_schema: {
      type: 'object',
      properties: { week_start: { type: 'string', description: 'Monday of the week, YYYY-MM-DD.' } },
      additionalProperties: false,
    },
  },
];

// Throws unless sql is one read-only SELECT over the allowed tables (or CTEs defined in it).
export function checkSql(sql) {
  const s = String(sql || '').trim().replace(/;\s*$/, '');
  if (!s) throw new Error('empty query');
  if (s.includes(';')) throw new Error('send one statement at a time');
  if (!/^(select|with)\b/i.test(s)) throw new Error('only SELECT queries are allowed');
  if (/\b(insert|update|delete|drop|alter|create|replace|pragma|attach|detach|vacuum|reindex|analyze|begin|commit)\b/i.test(s)) {
    throw new Error('the data is read-only');
  }
  // Outside quoted text values, the protected tables may not be named at all, however the query is written.
  const code = s.replace(/'(?:[^']|'')*'/g, "''");
  if (/\b(?:meta|slash_queue|sqlite_\w*|_cf_\w*|d1_\w*)\b/i.test(code)) throw new Error('that table is not available');
  // Every table read must be named plainly after FROM or JOIN, so the allowlist below sees it.
  if (/\b(?:from|join)\s*["`\[]/i.test(s)) throw new Error('write table names without quotes');
  if (/\bfrom\s+[A-Za-z_]\w*(?:\s+(?:as\s+)?[A-Za-z_]\w*)?\s*,/i.test(s)) throw new Error('use JOIN rather than commas between tables');
  const ctes = new Set([...s.matchAll(/(?:\bwith|,)\s*([A-Za-z_]\w*)\s+as\s*\(/gi)].map((m) => m[1].toLowerCase()));
  for (const m of s.matchAll(/\b(?:from|join)\s+([A-Za-z_]\w*)/gi)) {
    const t = m[1].toLowerCase();
    if (!TABLES.has(t) && !ctes.has(t)) throw new Error(`table "${m[1]}" is not available (use orders, ad_spend, order_profiles or digest_history)`);
  }
  return `SELECT * FROM (${s}) LIMIT ${ROW_LIMIT}`;
}

async function runTool(env, name, input) {
  if (name === 'query_data') {
    try {
      const { results } = await env.DB.prepare(checkSql(input.sql)).all();
      return JSON.stringify({ rows: results, row_count: results.length, truncated: results.length === ROW_LIMIT });
    } catch (e) {
      return JSON.stringify({ error: e.message });
    }
  }
  if (name === 'get_weekly_digest') {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS digest_history (week_start TEXT PRIMARY KEY, posted_at TEXT, facts TEXT, commentary TEXT)').run();
    const { results: weeks } = await env.DB.prepare('SELECT week_start FROM digest_history ORDER BY week_start DESC').all();
    const row = input.week_start
      ? await env.DB.prepare('SELECT * FROM digest_history WHERE week_start = ?').bind(input.week_start).first()
      : await env.DB.prepare('SELECT * FROM digest_history ORDER BY week_start DESC LIMIT 1').first();
    return JSON.stringify({ stored_weeks: weeks.map((w) => w.week_start), digest: row ? { week_start: row.week_start, facts: JSON.parse(row.facts || '{}'), analysis: row.commentary } : null });
  }
  return JSON.stringify({ error: `unknown tool ${name}` });
}

// Returns the answer text (with a warning line if it quotes numbers no tool returned).
export async function answerQuestion(env, question) {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 240_000 });
  const brief = await getBrief(env);
  const today = localYmd(new Date(), env.STORE_TIMEZONE || 'America/New_York');
  const messages = [{
    role: 'user',
    content: `Today is ${today} (store time).\n${brief ? `\nBusiness brief from the team (their own figures; may be out of date):\n${brief}\n` : ''}\nQuestion: ${question}`,
  }];
  const seen = [brief];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.beta.messages.create({
      model: ASK_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'high' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    if (response.stop_reason === 'refusal') throw new Error(`the model declined (${response.stop_details?.category || 'no category'})`);
    messages.push({ role: 'assistant', content: response.content });
    const calls = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason === 'tool_use' && calls.length) {
      const results = [];
      for (const call of calls) {
        const out = await runTool(env, call.name, call.input || {});
        seen.push(out);
        results.push({ type: 'tool_result', tool_use_id: call.id, content: out });
      }
      messages.push({ role: 'user', content: results });
      continue;
    }
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!text) throw new Error(`no answer (stop_reason: ${response.stop_reason})`);
    const bad = unverifiedNumbers(text, { seen, question });
    return bad.length ? `${text}\n\n:warning: Check these: ${bad.join(', ')} ${bad.length === 1 ? "isn't" : "aren't"} in the data I looked at.` : text;
  }
  throw new Error(`no answer after ${MAX_TURNS} rounds of looking things up`);
}
