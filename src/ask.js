// /bell ask: answers a teammate's question by letting Claude query the bell's own data, read-only.
// Tools: read-only SQL over four tables (never meta, which holds tokens, or the queue), and the stored
// weekly digests. Every number in the answer is checked against what the tools returned.

import Anthropic from '@anthropic-ai/sdk';
import { getBrief, changeBrief } from './brief.js';
import { unverifiedNumbers } from './digest.js';
import { localYmd } from './dashboard.js';
import { money } from './slack.js';

const ASK_MODEL = 'claude-sonnet-5-5';
const MAX_TURNS = 10;
const ROW_LIMIT = 200;
const TABLES = new Set(['orders', 'ad_spend', 'order_profiles', 'digest_history', 'site_traffic', 'search_daily', 'search_queries', 'search_pages', 'ga4_channels', 'ga4_organic_pages']);

const SYSTEM = `You are the growth analyst for On the Brightside, a small direct-to-consumer brand selling zero-sugar, zero-calorie "feel-good" canned drinks online (12- and 24-packs, a 4-pack sampler, and subscriptions through Skio). A teammate asked you a question in Slack. Answer it from the data, using the tools.

Data you can query with query_data (read-only SQL, SQLite dialect):
- orders: one row per online-store order the bell recorded. Columns: id, name (order number), created_at (ISO, UTC), local_date (YYYY-MM-DD, store time), total_cents, currency, items (JSON array of strings like "2× Guava Glow (12 Pack)"), landing_page, full_url, source, medium, campaign, content, term (from the visit's UTM tags; paid Meta is source 'meta' medium 'paid-social'; source 'cantrip' medium 'email' = emails sent by our sister brand Cantrip that linked here, not our own email), referrer, attribution_method, discount_codes (JSON array, or null when not recorded), discount_cents, tags (Shopify order tags; Skio subscription orders are tagged).
- ad_spend: platform ('meta', 'google' or 'vibe'), date (YYYY-MM-DD), campaign_id, campaign_name, spend_cents, impressions, clicks, platform_purchases and platform_revenue_cents (the platform's own claims, which overlap other channels), extra (JSON).
- order_profiles: OuterSignal profile per order: order_name (joins orders.name), age, gender, state, country, persona, occupation, order_count (1 = a new customer), total_spent_cents. Covers only some orders.
- site_traffic: Shopify's own site sessions per day and visit source: date (YYYY-MM-DD, store time), referrer_source (Shopify's group: direct, social, search, email, unknown...), utm_source, utm_medium, utm_campaign ('' when the visit wasn't tagged; lowercase source/medium), sessions, cart_sessions (added to cart), checkout_sessions (reached checkout), completed_sessions (completed checkout); a day with no visits has one zero row with referrer_source '(no visits)'. Every visit is counted here, not just ones that bought, so it gives conversion rates by source (completed_sessions / sessions). Meta paid traffic is utm_source 'facebook', utm_medium 'paid'.
- search_daily, search_queries, search_pages: Google Search Console per day (date YYYY-MM-DD): clicks, impressions and position (average ranking, 1 = top; average it across rows weighted by impressions: SUM(position * impressions) / SUM(impressions)). search_queries has query (lowercase, top 1,000 searches a day; Google hides rare searches, so query totals are below search_daily's), search_pages has page (path like /products/x).
- ga4_channels: GA4 per day and channel (Organic Search, Paid Social, Direct, Email...): sessions, engaged_sessions, engagement_seconds, key_events, revenue_cents (GA4's own revenue tracking, not store orders). ga4_organic_pages: the same per landing page (page) for Organic Search visits only.
- digest_history: week_start, facts (the JSON the weekly digest used), commentary (the analysis posted that week).
Money columns are stored in cents, but query results come back in dollars: any result column whose name ends in _cents is returned as a dollar amount like "$1,234.56" under the same name without _cents. So name every money result you compute with an _cents suffix (for example SUM(total_cents) AS revenue_cents) and it will arrive formatted. Do totals, comparisons and ratios in SQL (SUM, ROUND, ...) and quote the result as returned.
Always write money as dollars and cents, like $1,234.56; never as a number of cents.

get_weekly_digest returns a stored weekly digest (its numbers and analysis), the latest if you don't give week_start.

Answer in plain language for a founder who isn't a data analyst:
- Lead with the direct answer in one or two sentences, then up to five bullets starting with "• " with the supporting figures, then, if useful, one recommendation.
- Use only numbers that appear in your tool results or the business brief, written as they appear there. Never do arithmetic in your head and never estimate.
- Say plainly when the data can't answer the question, or when a figure rests on one or two orders.
- Slack formatting only (*bold* for a few words at most). No tables, no headings, under about 250 words.`;

const TOOLS = [
  {
    name: 'query_data',
    description: 'Run one read-only SQL SELECT (SQLite) against the data tables listed in your instructions (orders, ad_spend, order_profiles, site_traffic, search_*, ga4_*, digest_history). Returns up to 200 rows as JSON.',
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

// A result row with every *_cents column turned into a formatted dollar amount ("total_cents": 4674 -> "total": "$46.74").
export function inDollars(row, env = {}) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const m = /^(.*?)_?cents$/i.exec(k);
    if (m && m[1] && typeof v === 'number') out[m[1]] = money(Math.round(v), env.CURRENCY || 'USD');
    else out[k] = v;
  }
  return out;
}

// Earlier thread turns as alternating user/assistant messages, starting with a user turn.
function threadMessages(history) {
  const out = [];
  for (const h of history) {
    const text = String(h.text || '').trim();
    if (!text) continue;
    const last = out.at(-1);
    if (last && last.role === h.role) last.content += `\n\n${text}`;
    else out.push({ role: h.role, content: text });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  if (out.at(-1)?.role === 'user') out.push({ role: 'assistant', content: '(no reply)' }); // keep turns alternating
  return out;
}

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
    if (!TABLES.has(t) && !ctes.has(t)) throw new Error(`table "${m[1]}" is not available (use orders, ad_spend, order_profiles, site_traffic, the search_* and ga4_* tables, or digest_history)`);
  }
  return `SELECT * FROM (${s}) LIMIT ${ROW_LIMIT}`;
}

// Extra tools when the analyst is chatting in Slack (it can act on a teammate's request there).
const CHECKS = { profiles: '/admin/profiles-check', spend: '/admin/spend-check', orders: '/admin/orders-check', shopify: '/admin/shopify-check' };
const CHAT_TOOLS = [
  {
    name: 'update_business_brief',
    description: "Change the team's business brief, only when the person explicitly asks you to add to it, replace it or clear it. Returns the brief as it now reads.",
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'set', 'clear'], description: 'add a line, replace the whole brief, or clear it' },
        text: { type: 'string', description: 'The text to add or the new brief (empty for clear).' },
      },
      required: ['action', 'text'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'run_check',
    description: 'Run one of the bell\'s health checks and get its report: "profiles" (OuterSignal deliveries), "spend" (ad spend and email connections; takes up to a minute), "orders" (recent Shopify orders and what the bell did with each), "shopify" (Shopify connection).',
    input_schema: {
      type: 'object',
      properties: { check: { type: 'string', enum: Object.keys(CHECKS) } },
      required: ['check'],
      additionalProperties: false,
    },
    strict: true,
  },
];

const CHAT_NOTE = `

You are chatting in a Slack thread; earlier turns of the thread come first. Keep replies conversational and short unless the question needs detail. If asked to change the business brief, use update_business_brief and say what changed. If asked whether something is connected or working, use run_check. You can't post digests, change settings, or edit orders: say so and point to the /bell commands where one fits.`;

async function runTool(env, name, input, { runAdmin } = {}) {
  if (name === 'update_business_brief' && runAdmin) {
    const r = await changeBrief(env, input.action, input.text);
    return JSON.stringify({ ok: r.ok, result: r.message });
  }
  if (name === 'run_check' && runAdmin && CHECKS[input.check]) {
    const res = await runAdmin(CHECKS[input.check]);
    return JSON.stringify({ report: await res.text() });
  }
  if (name === 'query_data') {
    try {
      const { results } = await env.DB.prepare(checkSql(input.sql)).all();
      return JSON.stringify({ rows: results.map((r) => inDollars(r, env)), row_count: results.length, truncated: results.length === ROW_LIMIT });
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
// history: earlier turns of a Slack thread, [{ role: 'user' | 'assistant', text }], oldest first.
// runAdmin: given in Slack chat, it enables the brief and health-check tools.
export async function answerQuestion(env, question, { history = [], runAdmin = null } = {}) {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 240_000 });
  const brief = await getBrief(env);
  const today = localYmd(new Date(), env.STORE_TIMEZONE || 'America/New_York');
  const messages = threadMessages(history);
  messages.push({
    role: 'user',
    content: `Today is ${today} (store time).\n${brief ? `\nBusiness brief from the team (their own figures; may be out of date):\n${brief}\n` : ''}\nQuestion: ${question}`,
  });
  const seen = [brief, ...history.map((h) => h.text)];
  const tools = runAdmin ? [...TOOLS, ...CHAT_TOOLS] : TOOLS;
  const system = runAdmin ? SYSTEM + CHAT_NOTE : SYSTEM;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.beta.messages.create({
      model: ASK_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'high' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      tools,
      messages,
    });
    if (response.stop_reason === 'refusal') throw new Error(`the model declined (${response.stop_details?.category || 'no category'})`);
    messages.push({ role: 'assistant', content: response.content });
    const calls = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason === 'tool_use' && calls.length) {
      const results = [];
      for (const call of calls) {
        const out = await runTool(env, call.name, call.input || {}, { runAdmin });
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
