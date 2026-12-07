// Shopify store analytics (sessions and the visitor funnel) through ShopifyQL. Needs the read_reports scope.
// trafficCheck is a read-only probe: it shows which scopes the app has and what Shopify returns for a few
// queries, so the queries the digest will use can be confirmed against the live store before relying on them.
import { getShopifyToken, shopifyGraphql } from './shopify.js';
import { cantripCampaigns } from './cantrip.js';

const QUERY = `query ($q: String!) { shopifyqlQuery(query: $q) { tableData { columns { name dataType displayName } rows } parseErrors } }`;

export const PROBES = {
  sessions: 'FROM sessions SHOW sessions SINCE -7d UNTIL today',
  funnel: 'FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_reached_checkout, sessions_that_completed_checkout SINCE -7d UNTIL today',
  by_referrer: 'FROM sessions SHOW sessions GROUP BY referrer_source SINCE -7d UNTIL today ORDER BY sessions DESC LIMIT 10',
  by_utm: 'FROM sessions SHOW sessions GROUP BY utm_source, utm_medium SINCE -7d UNTIL today ORDER BY sessions DESC LIMIT 10',
};

// { columns, rows } or throws with Shopify's parse/GraphQL errors.
export async function shopifyql(env, q) {
  const j = await shopifyGraphql(env, QUERY, { q });
  if (j.errors) throw new Error((Array.isArray(j.errors) ? j.errors : [j.errors]).map((e) => e.message || JSON.stringify(e)).join('; '));
  const r = j.data?.shopifyqlQuery;
  if (r?.parseErrors?.length) throw new Error(`ShopifyQL: ${r.parseErrors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ')}`);
  return { columns: r?.tableData?.columns || [], rows: r?.tableData?.rows || [] };
}

export async function trafficCheck(env) {
  const lines = [];
  try {
    await getShopifyToken(env, true);
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'shopify_token'").first();
    const scope = row ? JSON.parse(row.value).scope || '' : '';
    const has = (s) => scope.split(',').map((x) => x.trim()).includes(s);
    lines.push(`Shopify scopes: ${scope || '(not reported)'}`);
    lines.push(`read_reports: ${has('read_reports') ? 'yes' : 'MISSING (needed for sessions and the funnel)'}  ·  read_customers: ${has('read_customers') ? 'yes' : 'MISSING (needed for repeat rate by channel)'}`);
  } catch (e) {
    return `Traffic check FAILED getting a Shopify token: ${e.message}`;
  }
  const probes = { ...PROBES, one_day_by_source: dayQuery(storeDay(env, 1)) };
  for (const [name, q] of Object.entries(probes)) {
    try {
      const { columns, rows } = await shopifyql(env, q);
      lines.push('', `${name}: OK — columns ${columns.map((c) => c.name).join(', ') || '(none)'}`, `  ${JSON.stringify(rows.slice(0, 5)).slice(0, 600)}`);
    } catch (e) {
      lines.push('', `${name}: FAILED — ${e.message.slice(0, 400)}`);
    }
  }
  const synced = await env.DB.prepare(`SELECT MIN(date) AS first, MAX(date) AS last, COUNT(DISTINCT date) AS days FROM site_traffic`).first()
    .catch(() => null);
  lines.push('', synced?.days ? `Stored traffic: ${synced.days} days (${synced.first} to ${synced.last}).` : 'Stored traffic: none yet (it syncs daily at 6am; /bell trafficsync 90 loads history).');
  const status = await backfillStatus(env).catch(() => null);
  const cantrip = await cantripCampaigns(env).catch(() => []);
  if (cantrip.length) lines.push(`Counted as Cantrip email (not in our Klaviyo): ${cantrip.join(', ')}`);
  if (status) lines.push(status);
  return lines.join('\n');
}

// ---- Daily traffic sync -------------------------------------------------------------------------------------
// One row per day and visit source in site_traffic, from ShopifyQL's sessions dataset (store time zone).

export const TRAFFIC_SCHEMA = `CREATE TABLE IF NOT EXISTS site_traffic (
  date            TEXT NOT NULL,   -- YYYY-MM-DD, store time
  referrer_source TEXT NOT NULL,   -- Shopify's referrer group: direct, social, search, email, unknown, ...
  utm_source      TEXT NOT NULL,   -- '' when the visit had no UTM tags
  utm_medium      TEXT NOT NULL,
  utm_campaign    TEXT NOT NULL,
  sessions            INTEGER NOT NULL,
  cart_sessions       INTEGER NOT NULL,  -- sessions that added to cart
  checkout_sessions   INTEGER NOT NULL,  -- sessions that reached checkout
  completed_sessions  INTEGER NOT NULL,  -- sessions that completed checkout
  PRIMARY KEY (date, referrer_source, utm_source, utm_medium, utm_campaign)
)`;

const dayQuery = (d) => `FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_reached_checkout, sessions_that_completed_checkout GROUP BY referrer_source, utm_source, utm_medium, utm_campaign SINCE ${d} UNTIL ${d} LIMIT 1000`;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const nextDay = (ymd) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};
export const storeDay = (env, daysBack = 0) => new Intl.DateTimeFormat('en-CA', {
  timeZone: env.STORE_TIMEZONE || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() - daysBack * 86400000));

const int = (x) => Math.round(Number(x) || 0);
const str = (x) => (x == null ? '' : String(x));

// Shopify rate-limits analytics queries, so days are fetched one at a time with a pause between them, and a
// rate-limited day is retried after a longer wait. Tests shorten these.
export const timing = { pauseMs: 1500, retryMs: [10000, 30000, 60000], budgetMs: 12 * 60000 };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const isRateLimit = (e) => /rate.?limit|throttl|\b429\b/i.test(e.message);

async function fetchDay(env, d) {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await shopifyql(env, dayQuery(d))).rows;
    } catch (e) {
      if (!isRateLimit(e) || attempt >= timing.retryMs.length) throw e;
      await sleep(timing.retryMs[attempt]);
    }
  }
}

// Replaces site_traffic for each day from start to end (inclusive). With skipStored, days already saved
// (other than the last 3, which Shopify may still be filling in) are left alone, so a backfill that stopped
// part-way picks up where it left off. Returns { days, rows, skipped, error?, stoppedAt? }: days saved
// before an error are kept.
export async function syncTraffic(env, start, end, { skipStored = false, maxDays = 120 } = {}) {
  if (!YMD.test(start) || !YMD.test(end) || start > end) return { error: 'bad date range' };
  await env.DB.prepare(TRAFFIC_SCHEMA).run();
  const stored = new Set();
  if (skipStored) {
    const recent = storeDay(env, 3);
    const { results } = await env.DB.prepare('SELECT DISTINCT date FROM site_traffic WHERE date BETWEEN ? AND ? AND date < ?').bind(start, end, recent).all();
    results.forEach((r) => stored.add(r.date));
  }
  const began = Date.now();
  let days = 0;
  let saved = 0;
  let skipped = 0;
  let first = true;
  for (let d = start, n = 0; d <= end && n < 120; d = nextDay(d), n++) {
    if (stored.has(d)) { skipped++; continue; }
    if (days >= maxDays) return { days, rows: saved, skipped, more: true };
    if (Date.now() - began > timing.budgetMs) return { days, rows: saved, skipped, stoppedAt: d, error: 'ran out of time' };
    if (!first) await sleep(timing.pauseMs);
    first = false;
    let rows;
    try {
      rows = await fetchDay(env, d);
    } catch (e) {
      if (!days) throw e;
      return { days, rows: saved, skipped, stoppedAt: d, error: e.message };
    }
    const merged = new Map(); // the same key can come back twice when only letter case differs
    for (const r of rows) {
      const k = [str(r.referrer_source) || 'unknown', str(r.utm_source).toLowerCase(), str(r.utm_medium).toLowerCase(), str(r.utm_campaign)];
      const key = JSON.stringify(k);
      const t = merged.get(key) || { k, s: 0, c: 0, ch: 0, done: 0 };
      t.s += int(r.sessions);
      t.c += int(r.sessions_with_cart_additions);
      t.ch += int(r.sessions_that_reached_checkout);
      t.done += int(r.sessions_that_completed_checkout);
      merged.set(key, t);
    }
    // A day with no visits still gets a zero row, so it counts as loaded
    if (!merged.size) merged.set('none', { k: ['(no visits)', '', '', ''], s: 0, c: 0, ch: 0, done: 0 });
    const stmts = [env.DB.prepare('DELETE FROM site_traffic WHERE date = ?').bind(d)];
    for (const t of merged.values()) {
      stmts.push(env.DB.prepare(`INSERT INTO site_traffic (date, referrer_source, utm_source, utm_medium, utm_campaign,
        sessions, cart_sessions, checkout_sessions, completed_sessions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(d, ...t.k, t.s, t.c, t.ch, t.done));
    }
    await env.DB.batch(stmts);
    saved += merged.size;
    days++;
  }
  return { days, rows: saved, skipped };
}

// The label a visit source is reported under: its UTM source / medium when tagged, else Shopify's referrer group.
export const CHANNEL_SQL = "CASE WHEN utm_source <> '' THEN utm_source || ' / ' || COALESCE(NULLIF(utm_medium, ''), '(none)') ELSE referrer_source || ' (untagged)' END";

// Totals and per-channel rows for one week { start, end }, or null when nothing was synced for it.
export async function trafficWeek(env, w) {
  await env.DB.prepare(TRAFFIC_SCHEMA).run();
  const sums = 'SUM(sessions) AS sessions, SUM(cart_sessions) AS cart, SUM(checkout_sessions) AS checkout, SUM(completed_sessions) AS completed';
  const total = await env.DB.prepare(`SELECT COUNT(DISTINCT date) AS days, ${sums} FROM site_traffic WHERE date BETWEEN ? AND ?`).bind(w.start, w.end).first();
  if (!total?.days) return null;
  const { results: channels } = await env.DB.prepare(`SELECT ${CHANNEL_SQL} AS channel, ${sums} FROM site_traffic
    WHERE date BETWEEN ? AND ? GROUP BY channel HAVING SUM(sessions) > 0 ORDER BY sessions DESC`).bind(w.start, w.end).all();
  const { results: campaigns } = await env.DB.prepare(`SELECT utm_campaign AS campaign, ${CHANNEL_SQL} AS channel, ${sums} FROM site_traffic
    WHERE date BETWEEN ? AND ? AND utm_campaign <> '' GROUP BY campaign, channel ORDER BY sessions DESC LIMIT 8`).bind(w.start, w.end).all();
  return { ...total, channels, campaigns };
}

// ---- Background backfill --------------------------------------------------------------------------------------
// A long backfill can't run in one go (Cloudflare limits how long one run takes and how many requests it makes),
// so /bell trafficsync just records the range, and the per-minute cron loads a few days at a time.
const BACKFILL_KEY = 'traffic_backfill';
const DAYS_PER_RUN = 5;

export async function startTrafficBackfill(env, start, end) {
  await env.DB.prepare(TRAFFIC_SCHEMA).run();
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(BACKFILL_KEY, JSON.stringify({ start, end, started: new Date().toISOString() })).run();
}

async function backfillState(env) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(BACKFILL_KEY).first();
  return row ? JSON.parse(row.value) : null;
}

// Per-minute step. Returns what it did, or null when no backfill is running.
export async function runTrafficBackfill(env) {
  const b = await backfillState(env);
  if (!b) return null;
  const r = await syncTraffic(env, b.start, b.end, { skipStored: true, maxDays: DAYS_PER_RUN }).catch((e) => ({ error: e.message, days: 0 }));
  if (r.error) {
    b.lastError = r.error;
    b.errors = (b.errors || 0) + 1;
    if (b.errors >= 30 && !r.days) { // 30 failed minutes in a row: give up and say so in /bell traffic
      b.gaveUp = true;
    }
  } else {
    b.errors = 0;
    delete b.lastError;
  }
  if (!r.error && !r.more) {
    await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(BACKFILL_KEY).run();
    await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind('traffic_backfill_done', JSON.stringify({ start: b.start, end: b.end, finished: new Date().toISOString() })).run();
    return { ...r, finished: true };
  }
  if (b.gaveUp) await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(BACKFILL_KEY).run();
  else await env.DB.prepare('UPDATE meta SET value = ? WHERE key = ?').bind(JSON.stringify(b), BACKFILL_KEY).run();
  if (b.gaveUp) {
    await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind('traffic_backfill_done', JSON.stringify({ start: b.start, end: b.end, gaveUp: b.lastError })).run();
  }
  return r;
}

// One line for /bell traffic.
export async function backfillStatus(env) {
  const b = await backfillState(env);
  if (b) {
    const { n } = await env.DB.prepare('SELECT COUNT(DISTINCT date) AS n FROM site_traffic WHERE date BETWEEN ? AND ?').bind(b.start, b.end).first();
    const total = Math.round((Date.parse(b.end) - Date.parse(b.start)) / 86400000) + 1;
    return `Backfill running: ${n} of ${total} days loaded (${b.start} to ${b.end}), about ${DAYS_PER_RUN} days a minute.${b.lastError ? ` Last attempt: ${b.lastError} (it keeps retrying).` : ''}`;
  }
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'traffic_backfill_done'").first();
  if (!row) return null;
  const d = JSON.parse(row.value);
  return d.gaveUp ? `Last backfill (${d.start} to ${d.end}) stopped after repeated errors: ${d.gaveUp}. Run /bell trafficsync again to resume.`
    : `Last backfill (${d.start} to ${d.end}) finished ${d.finished.slice(0, 16).replace('T', ' ')} UTC.`;
}
