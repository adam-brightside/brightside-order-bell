// Weekly digest: last full week (Mon–Sun, store time zone) vs the week before, posted to Slack
// with a few bullets of commentary from Claude. Only the computed numbers below are sent to the API.

import Anthropic from '@anthropic-ai/sdk';
import { slackApi, esc, money } from './slack.js';
import { periodStarts, localParts } from './dashboard.js';

const DIGEST_MODEL = 'claude-sonnet-5-5';

const addDays = (ymd, n) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const fmtDay = (ymd) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${ymd}T00:00:00Z`));

// The two weeks to compare, as local dates (orders.local_date is already in the store's time zone).
export function digestWeeks(now, tz) {
  const thisMonday = periodStarts(now, tz, 1).weekStart;
  return {
    last: { start: addDays(thisMonday, -7), end: addDays(thisMonday, -1) },
    prior: { start: addDays(thisMonday, -14), end: addDays(thisMonday, -8) },
  };
}

// Mondays at 8am in the store's time zone. The hourly cron runs at :00 UTC, so exactly one run matches,
// whichever UTC hour that is (12:00 in summer, 13:00 in winter for America/New_York).
export function isDigestTime(now, tz) {
  const p = localParts(now, tz);
  return p.weekday === 'Mon' && p.hour === 8;
}

// "+12%", "-40%", "new", "gone" or "flat", from this week's and last week's values.
export function change(now, before) {
  if (!before) return now ? 'new' : 'flat';
  if (!now) return 'gone';
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0 ? 'flat' : `${pct > 0 ? '+' : ''}${pct}%`;
}

async function weekTotals(env, w) {
  const r = await env.DB.prepare(
    'SELECT COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents FROM orders WHERE local_date BETWEEN ? AND ?',
  ).bind(w.start, w.end).first();
  return { orders: r.n, cents: r.cents };
}

// Top 5 of last week for one grouping, each with the same group's numbers from the prior week.
async function topGroups(env, keySql, weeks) {
  const query = `SELECT ${keySql} AS k, COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents
    FROM orders WHERE local_date BETWEEN ? AND ? AND ${keySql} IS NOT NULL AND ${keySql} != ''
    GROUP BY k`;
  const [{ results: last }, { results: prior }] = await Promise.all([
    env.DB.prepare(`${query} ORDER BY n DESC, cents DESC LIMIT 5`).bind(weeks.last.start, weeks.last.end).all(),
    env.DB.prepare(query).bind(weeks.prior.start, weeks.prior.end).all(),
  ]);
  const before = new Map(prior.map((r) => [r.k, r]));
  return last.map((r) => {
    const p = before.get(r.k) || { n: 0, cents: 0 };
    return { name: r.k, orders: r.n, revenueCents: r.cents, priorOrders: p.n, priorRevenueCents: p.cents };
  });
}

export async function computeDigest(env, now = new Date()) {
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  const weeks = digestWeeks(now, tz);
  const [last, prior, channels, campaigns, ads] = await Promise.all([
    weekTotals(env, weeks.last),
    weekTotals(env, weeks.prior),
    topGroups(env, "source || ' / ' || medium", weeks),
    topGroups(env, 'campaign', weeks),
    topGroups(env, 'term', weeks),
  ]);
  return { weeks, last, prior, channels, campaigns, ads, currency: env.CURRENCY || 'USD' };
}

// The digest as plain values, already formatted, so the model can quote them without doing any math.
export function digestFacts(d) {
  const m = (cents) => money(cents, d.currency);
  const aov = (t) => (t.orders ? m(Math.round(t.cents / t.orders)) : 'n/a');
  const group = (g) => ({
    name: g.name,
    orders: g.orders,
    revenue: m(g.revenueCents),
    prior_week_orders: g.priorOrders,
    prior_week_revenue: m(g.priorRevenueCents),
    orders_change: change(g.orders, g.priorOrders),
    revenue_change: change(g.revenueCents, g.priorRevenueCents),
  });
  return {
    last_week: `${fmtDay(d.weeks.last.start)}–${fmtDay(d.weeks.last.end)}`,
    prior_week: `${fmtDay(d.weeks.prior.start)}–${fmtDay(d.weeks.prior.end)}`,
    totals: {
      orders: d.last.orders,
      revenue: m(d.last.cents),
      average_order_value: aov(d.last),
      prior_week_orders: d.prior.orders,
      prior_week_revenue: m(d.prior.cents),
      prior_week_average_order_value: aov(d.prior),
      orders_change: change(d.last.orders, d.prior.orders),
      revenue_change: change(d.last.cents, d.prior.cents),
      average_order_value_change: d.last.orders && d.prior.orders
        ? change(d.last.cents / d.last.orders, d.prior.cents / d.prior.orders) : 'n/a',
    },
    top_source_medium: d.channels.map(group),
    top_campaigns: d.campaigns.map(group),
    top_ads: d.ads.map(group),
  };
}

export function renderNumbers(f) {
  const t = f.totals;
  const section = (title, rows) => [
    `*${title}*`,
    ...(rows.length
      ? rows.map((r) => `• ${esc(r.name)}: ${r.orders} order${r.orders === 1 ? '' : 's'} (${r.orders_change}) · ${r.revenue} (${r.revenue_change})`)
      : ['• _none last week_']),
  ].join('\n');
  return [
    `*Orders:* ${t.orders} (${t.orders_change} vs ${t.prior_week_orders})`,
    `*Revenue:* ${t.revenue} (${t.revenue_change} vs ${t.prior_week_revenue})`,
    `*Average order:* ${t.average_order_value} (${t.average_order_value_change} vs ${t.prior_week_average_order_value})`,
    '',
    section('Top source / medium', f.top_source_medium),
    '',
    section('Top campaigns', f.top_campaigns),
    '',
    section('Top ads (Term)', f.top_ads),
  ].join('\n');
}

const SYSTEM_PROMPT = `You write a short weekly sales note for the team behind a canned soda brand. You get last week's online-store numbers and the week before's as JSON, already formatted.

Write 3 to 5 short bullets for Slack:
- what moved most, and the likely reason (say "likely" or "possibly": you only see these numbers)
- finish with exactly one suggested action

Rules:
- Use only numbers that appear in the JSON, written exactly as they appear there. Never calculate, estimate, round or invent a number, percentage, total or difference.
- If there were few orders, say the week is too small to read much into.
- Plain text. Start each bullet with "• ". No title, no bold, no intro or sign-off.`;

// Commentary text from Claude. Throws if the call fails or returns nothing usable.
export async function fetchCommentary(env, facts) {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 120_000 });
  const response = await client.beta.messages.create({
    model: DIGEST_MODEL,
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    // If a safety classifier declines, the API retries on its default fallback model in the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: JSON.stringify(facts, null, 1) }],
  });
  if (response.stop_reason === 'refusal') throw new Error(`the model declined (${response.stop_details?.category || 'no category'})`);
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (!text) throw new Error(`empty response (stop_reason: ${response.stop_reason})`);
  return text;
}

// Numbers in the commentary that aren't in the data (ignoring $ , and %), so a slip is flagged, not trusted.
export function unverifiedNumbers(commentary, facts) {
  const norm = (s) => s.replace(/[$,%+]/g, '');
  const known = new Set((JSON.stringify(facts).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(norm));
  const used = (commentary.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(norm);
  return [...new Set(used.filter((n) => !known.has(n)))];
}

const digestChannel = (env) => env.DIGEST_CHANNEL_ID || '';

// Computes, comments and posts the digest. Returns a short summary of what happened.
export async function sendWeeklyDigest(env, now = new Date()) {
  const channel = digestChannel(env);
  if (!channel) throw new Error('DIGEST_CHANNEL_ID is not set — add it in wrangler.toml');
  const facts = digestFacts(await computeDigest(env, now));

  let commentary;
  let commentaryNote = null;
  try {
    commentary = await fetchCommentary(env, facts);
    const bad = unverifiedNumbers(commentary, facts);
    if (bad.length) commentaryNote = `:warning: Check these: ${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not in the numbers above.`;
  } catch (e) {
    console.error('Digest commentary failed:', e.message);
    commentary = null;
    commentaryNote = `:warning: The AI commentary couldn't be generated this week (${e.message}). The numbers above are complete.`;
  }

  const title = `:bar_chart: Weekly orders digest: ${facts.last_week} vs ${facts.prior_week}`;
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: `*${title}*` } },
    { type: 'section', text: { type: 'mrkdwn', text: renderNumbers(facts).slice(0, 2990) } },
  ];
  if (commentary) {
    blocks.push({ type: 'divider' }, { type: 'section', text: { type: 'mrkdwn', text: esc(commentary).slice(0, 2990) } });
  }
  if (commentaryNote) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: commentaryNote.slice(0, 2990) }] });

  await slackApi('chat.postMessage', {
    channel,
    text: `${title}: ${facts.totals.orders} orders, ${facts.totals.revenue}`,
    blocks,
    unfurl_links: false,
  }, env);
  return { week: facts.last_week, orders: facts.totals.orders, revenue: facts.totals.revenue, commentary: !!commentary, note: commentaryNote };
}

// Called from the hourly cron: sends the digest on Monday 8am (store time), once per week.
export async function maybeSendWeeklyDigest(env, now) {
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  if (!isDigestTime(now, tz) || !digestChannel(env)) return null;
  const week = digestWeeks(now, tz).last.start;
  const sent = await env.DB.prepare("SELECT value FROM meta WHERE key = 'digest_sent_for'").first();
  if (sent?.value === week) return null;
  const r = await sendWeeklyDigest(env, now);
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('digest_sent_for', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(week).run();
  return r;
}
