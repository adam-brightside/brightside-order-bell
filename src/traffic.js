// Shopify store analytics (sessions and the visitor funnel) through ShopifyQL. Needs the read_reports scope.
// trafficCheck is a read-only probe: it shows which scopes the app has and what Shopify returns for a few
// queries, so the queries the digest will use can be confirmed against the live store before relying on them.
import { getShopifyToken, shopifyGraphql } from './shopify.js';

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
  lines.push('', synced?.days ? `Stored traffic: ${synced.days} days (${synced.first} to ${synced.last}).` : 'Stored traffic: none yet (it syncs daily at 6am; /admin/traffic-sync?days=60 backfills).');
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

// Replaces site_traffic for each day from start to end (inclusive). Returns { days, rows } or { error }.
export async function syncTraffic(env, start, end) {
  if (!YMD.test(start) || !YMD.test(end) || start > end) return { error: 'bad date range' };
  await env.DB.prepare(TRAFFIC_SCHEMA).run();
  let days = 0;
  let saved = 0;
  for (let d = start; d <= end && days < 120; d = nextDay(d), days++) {
    const { rows } = await shopifyql(env, dayQuery(d));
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
    const stmts = [env.DB.prepare('DELETE FROM site_traffic WHERE date = ?').bind(d)];
    for (const t of merged.values()) {
      stmts.push(env.DB.prepare(`INSERT INTO site_traffic (date, referrer_source, utm_source, utm_medium, utm_campaign,
        sessions, cart_sessions, checkout_sessions, completed_sessions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(d, ...t.k, t.s, t.c, t.ch, t.done));
    }
    await env.DB.batch(stmts);
    saved += merged.size;
  }
  return { days, rows: saved };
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
    WHERE date BETWEEN ? AND ? GROUP BY channel ORDER BY sessions DESC`).bind(w.start, w.end).all();
  const { results: campaigns } = await env.DB.prepare(`SELECT utm_campaign AS campaign, ${CHANNEL_SQL} AS channel, ${sums} FROM site_traffic
    WHERE date BETWEEN ? AND ? AND utm_campaign <> '' GROUP BY campaign, channel ORDER BY sessions DESC LIMIT 8`).bind(w.start, w.end).all();
  return { ...total, channels, campaigns };
}
