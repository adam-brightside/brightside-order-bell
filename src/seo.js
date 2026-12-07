// SEO and site-behaviour data from Google: Search Console (what people searched, clicks, impressions, ranking
// position, which pages) and GA4 (sessions, engagement and key events by channel, and organic landing pages).
// Settings: GOOGLE_SERVICE_ACCOUNT_JSON (secret), GSC_SITE_URL (e.g. "sc-domain:drinkbrightside.com"),
// GA4_PROPERTY_ID (digits), BRAND_TERMS (comma-separated words that make a search "branded").
// Days are loaded in the background, a few per minute, like the Shopify traffic backfill.
import { googleApi, googleConnected, serviceAccountEmail } from './google.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS search_daily (date TEXT PRIMARY KEY, clicks INTEGER NOT NULL, impressions INTEGER NOT NULL, position REAL)`,
  `CREATE TABLE IF NOT EXISTS search_queries (date TEXT NOT NULL, query TEXT NOT NULL, clicks INTEGER NOT NULL, impressions INTEGER NOT NULL,
    position REAL, PRIMARY KEY (date, query))`,
  `CREATE TABLE IF NOT EXISTS search_pages (date TEXT NOT NULL, page TEXT NOT NULL, clicks INTEGER NOT NULL, impressions INTEGER NOT NULL,
    position REAL, PRIMARY KEY (date, page))`,
  `CREATE TABLE IF NOT EXISTS ga4_channels (date TEXT NOT NULL, channel TEXT NOT NULL, sessions INTEGER NOT NULL, engaged_sessions INTEGER NOT NULL,
    engagement_seconds INTEGER NOT NULL, key_events INTEGER NOT NULL, revenue_cents INTEGER NOT NULL, PRIMARY KEY (date, channel))`,
  `CREATE TABLE IF NOT EXISTS ga4_organic_pages (date TEXT NOT NULL, page TEXT NOT NULL, sessions INTEGER NOT NULL, engaged_sessions INTEGER NOT NULL,
    key_events INTEGER NOT NULL, revenue_cents INTEGER NOT NULL, PRIMARY KEY (date, page))`,
  `CREATE TABLE IF NOT EXISTS seo_synced (date TEXT NOT NULL, source TEXT NOT NULL, at TEXT, PRIMARY KEY (date, source))`,
];
export const SEO_TABLES = ['search_daily', 'search_queries', 'search_pages', 'ga4_channels', 'ga4_organic_pages'];

export async function ensureSeoSchema(env) {
  for (const s of SCHEMA) await env.DB.prepare(s).run();
}

const gscOn = (env) => googleConnected(env) && !!env.GSC_SITE_URL;
const ga4On = (env) => googleConnected(env) && !!env.GA4_PROPERTY_ID;
export const seoConnected = (env) => gscOn(env) || ga4On(env);

const gscUrl = (env) => `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(env.GSC_SITE_URL)}/searchAnalytics/query`;
const ga4Url = (env) => `https://analyticsdata.googleapis.com/v1beta/properties/${String(env.GA4_PROPERTY_ID).replace(/\D/g, '')}:runReport`;
const int = (x) => Math.round(Number(x) || 0);
const cents = (x) => Math.round((Number(x) || 0) * 100);

async function replaceDay(env, table, d, cols, rows) {
  const stmts = [env.DB.prepare(`DELETE FROM ${table} WHERE date = ?`).bind(d)];
  for (const r of rows) {
    stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO ${table} (date, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`).bind(d, ...r));
  }
  await env.DB.batch(stmts);
}

async function gscDay(env, d) {
  const q = (dimensions, rowLimit) => googleApi(env, gscUrl(env), { startDate: d, endDate: d, dimensions, rowLimit, dataState: 'all' }).then((j) => j.rows || []);
  const [total] = await q([], 1);
  // Position is averaged weighted by impressions when days are combined, so store it per row as reported.
  await replaceDay(env, 'search_daily', d, ['clicks', 'impressions', 'position'],
    [[int(total?.clicks), int(total?.impressions), total?.position ?? null]]);
  const queries = await q(['query'], 1000);
  await replaceDay(env, 'search_queries', d, ['query', 'clicks', 'impressions', 'position'],
    queries.map((r) => [String(r.keys[0]).toLowerCase(), int(r.clicks), int(r.impressions), r.position]));
  const pages = await q(['page'], 500);
  await replaceDay(env, 'search_pages', d, ['page', 'clicks', 'impressions', 'position'],
    pages.map((r) => [pagePath(r.keys[0]), int(r.clicks), int(r.impressions), r.position]));
}

// "https://drinkbrightside.com/products/x?y" -> "/products/x"
function pagePath(u) {
  try {
    return new URL(u).pathname;
  } catch {
    return String(u);
  }
}

const ga4Row = (r) => [...r.dimensionValues.map((v) => v.value), ...r.metricValues.map((v) => v.value)];

async function ga4Day(env, d) {
  const report = (body) => googleApi(env, ga4Url(env), { dateRanges: [{ startDate: d, endDate: d }], limit: 500, ...body }).then((j) => (j.rows || []).map(ga4Row));
  const metrics = [{ name: 'sessions' }, { name: 'engagedSessions' }, { name: 'userEngagementDuration' }, { name: 'keyEvents' }, { name: 'purchaseRevenue' }];
  const channels = await report({ dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics });
  await replaceDay(env, 'ga4_channels', d, ['channel', 'sessions', 'engaged_sessions', 'engagement_seconds', 'key_events', 'revenue_cents'],
    channels.map(([ch, s, e, sec, k, rev]) => [ch || '(not set)', int(s), int(e), int(sec), int(k), cents(rev)]));
  const pages = await report({
    dimensions: [{ name: 'landingPage' }],
    metrics: [{ name: 'sessions' }, { name: 'engagedSessions' }, { name: 'keyEvents' }, { name: 'purchaseRevenue' }],
    dimensionFilter: { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { value: 'Organic Search' } } },
    orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
    limit: 200,
  });
  // The same path can come back more than once (e.g. "(not set)"): merge before saving.
  const merged = new Map();
  for (const [page, s, e, k, rev] of pages) {
    const p = (page || '(not set)').split('?')[0];
    const t = merged.get(p) || [p, 0, 0, 0, 0];
    t[1] += int(s); t[2] += int(e); t[3] += int(k); t[4] += cents(rev);
    merged.set(p, t);
  }
  await replaceDay(env, 'ga4_organic_pages', d, ['page', 'sessions', 'engaged_sessions', 'key_events', 'revenue_cents'], [...merged.values()]);
}

const nextDay = (ymd) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};
export const storeDay = (env, daysBack = 0) => new Intl.DateTimeFormat('en-CA', {
  timeZone: env.STORE_TIMEZONE || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() - daysBack * 86400000));

// Loads up to maxDays missing days between start and end for each connected source. Days in the last 4
// (still being filled in by Google) are always reloaded. Returns { days, more, next, errors }: next is the date to
// carry on from.
export async function syncSeo(env, start, end, { maxDays = 4 } = {}) {
  await ensureSeoSchema(env);
  const sources = [gscOn(env) && ['gsc', gscDay], ga4On(env) && ['ga4', ga4Day]].filter(Boolean);
  const fresh = storeDay(env, 4);
  const { results } = await env.DB.prepare('SELECT date, source FROM seo_synced WHERE date BETWEEN ? AND ? AND date < ?').bind(start, end, fresh).all();
  const done = new Set(results.map((r) => `${r.date}|${r.source}`));
  const errors = [];
  let days = 0;
  for (let d = start; d <= end; d = nextDay(d)) {
    const todo = sources.filter(([s]) => !done.has(`${d}|${s}`));
    if (!todo.length) continue;
    if (days >= maxDays) return { days, more: true, next: d, errors };
    days++;
    for (const [s, load] of todo) {
      try {
        await load(env, d);
        await env.DB.prepare('INSERT OR REPLACE INTO seo_synced (date, source, at) VALUES (?, ?, ?)').bind(d, s, new Date().toISOString()).run();
      } catch (e) {
        errors.push(`${s === 'gsc' ? 'Search Console' : 'GA4'} ${d}: ${e.message}`);
      }
    }
    if (errors.length) return { days, more: true, next: d, errors };
  }
  return { days, more: false, next: null, errors };
}

// ---- Background loading: /bell seosync records a range, the per-minute cron loads it -----------------------
const JOB_KEY = 'seo_backfill';

export async function startSeoBackfill(env, start, end) {
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(JOB_KEY, JSON.stringify({ start, end, from: start, failures: 0 })).run();
}

export async function runSeoBackfill(env) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(JOB_KEY).first();
  if (!row || !seoConnected(env)) return null;
  const job = JSON.parse(row.value);
  const r = await syncSeo(env, job.start, job.end).catch((e) => ({ errors: [e.message], more: true, days: 0 }));
  if (r.errors.length) {
    job.failures = (job.failures || 0) + 1;
    job.lastError = r.errors[0];
  } else {
    job.failures = 0;
    delete job.lastError;
  }
  if (r.next) job.start = r.next; // carry on from here next minute
  const finished = !r.more && !r.errors.length;
  if (finished || job.failures >= 20) {
    await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(JOB_KEY).run();
    await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind('seo_backfill_done', JSON.stringify({ ...job, finished: new Date().toISOString(), ok: finished })).run();
  } else {
    await env.DB.prepare('UPDATE meta SET value = ? WHERE key = ?').bind(JSON.stringify(job), JOB_KEY).run();
  }
  return r;
}

// ---- /bell seo: what's connected and what Google returns ---------------------------------------------------
export async function seoCheck(env) {
  if (!googleConnected(env)) {
    return 'Google not connected: add the service account key as the GOOGLE_SERVICE_ACCOUNT_JSON secret in Cloudflare.';
  }
  const lines = [];
  try {
    lines.push(`Service account: ${serviceAccountEmail(env)} (add this email as a user in Search Console and GA4)`);
    const sites = await googleApi(env, 'https://searchconsole.googleapis.com/webmasters/v3/sites');
    const list = (sites.siteEntry || []).map((s) => `${s.siteUrl} (${s.permissionLevel})`);
    lines.push(`Search Console properties it can see: ${list.join(', ') || 'none yet'}`);
  } catch (e) {
    lines.push(`Google sign-in or Search Console list FAILED: ${e.message}`);
  }
  const yesterday = storeDay(env, 3);
  if (!env.GSC_SITE_URL) lines.push('GSC_SITE_URL not set: copy one of the properties above (e.g. sc-domain:drinkbrightside.com) into it.');
  else {
    try {
      const j = await googleApi(env, gscUrl(env), { startDate: yesterday, endDate: yesterday, dimensions: ['query'], rowLimit: 3, dataState: 'all' });
      lines.push(`Search Console ${env.GSC_SITE_URL}, ${yesterday}: OK — top searches ${(j.rows || []).map((r) => `"${r.keys[0]}" ${r.clicks} clicks`).join(', ') || '(none)'}`);
    } catch (e) {
      lines.push(`Search Console ${env.GSC_SITE_URL}: FAILED — ${e.message}`);
    }
  }
  if (!env.GA4_PROPERTY_ID) lines.push('GA4_PROPERTY_ID not set: GA4 > Admin > Property details > Property ID (digits).');
  else {
    try {
      const j = await googleApi(env, ga4Url(env), { dateRanges: [{ startDate: yesterday, endDate: yesterday }], dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: [{ name: 'sessions' }], limit: 5 });
      lines.push(`GA4 property ${env.GA4_PROPERTY_ID}, ${yesterday}: OK — ${(j.rows || []).map((r) => `${r.dimensionValues[0].value} ${r.metricValues[0].value}`).join(', ') || '(no sessions)'}`);
    } catch (e) {
      lines.push(`GA4 property ${env.GA4_PROPERTY_ID}: FAILED — ${e.message}`);
    }
  }
  await ensureSeoSchema(env);
  const stored = await env.DB.prepare("SELECT source, COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last FROM seo_synced GROUP BY source").all();
  lines.push('', ...(stored.results.length ? stored.results.map((r) => `Stored ${r.source === 'gsc' ? 'Search Console' : 'GA4'}: ${r.n} days (${r.first} to ${r.last}).`)
    : ['Stored: nothing yet (/bell seosync 90 loads history; the last few days refresh every morning).']));
  const job = await env.DB.prepare("SELECT key, value FROM meta WHERE key IN ('seo_backfill', 'seo_backfill_done')").all();
  for (const { key, value } of job.results) {
    const j = JSON.parse(value);
    if (key === 'seo_backfill') lines.push(`Loading ${j.from || j.start} to ${j.end} (now at ${j.start}) in the background, about 4 days a minute.${j.lastError ? ` Last attempt: ${j.lastError} (it keeps retrying).` : ''}`);
    else lines.push(j.ok ? `Last load (${j.from || j.start} to ${j.end}) finished ${j.finished.slice(0, 16).replace('T', ' ')} UTC.` : `Last load (${j.start} to ${j.end}) stopped after repeated errors: ${j.lastError}`);
  }
  return lines.join('\n');
}

// ---- Weekly facts for the digest ------------------------------------------------------------------------
const brandTerms = (env) => String(env.BRAND_TERMS || 'brightside,otb').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
const isBranded = (env, q) => brandTerms(env).some((t) => q.includes(t));

const addDays = (ymd, n) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

// Raw weekly sums for the digest, or {} when nothing is stored for last week.
export async function seoWeeks(env, weeks) {
  await ensureSeoSchema(env);
  const out = {};
  const four = { start: addDays(weeks.last.start, -21), end: weeks.last.end };
  const covered = await env.DB.prepare("SELECT COUNT(*) AS n FROM seo_synced WHERE source = 'gsc' AND date BETWEEN ? AND ?").bind(weeks.last.start, weeks.last.end).first();
  if (covered.n) {
    const totals = (w) => env.DB.prepare(`SELECT SUM(clicks) AS clicks, SUM(impressions) AS impressions,
      SUM(position * impressions) / NULLIF(SUM(impressions), 0) AS position, COUNT(*) AS days FROM search_daily WHERE date BETWEEN ? AND ?`).bind(w.start, w.end).first();
    const byQuery = (w, extra = '') => env.DB.prepare(`SELECT query, SUM(clicks) AS clicks, SUM(impressions) AS impressions,
      SUM(position * impressions) / NULLIF(SUM(impressions), 0) AS position FROM search_queries WHERE date BETWEEN ? AND ? GROUP BY query ${extra}`)
      .bind(w.start, w.end).all().then((r) => r.results);
    const byPage = (w) => env.DB.prepare(`SELECT page, SUM(clicks) AS clicks, SUM(impressions) AS impressions,
      SUM(position * impressions) / NULLIF(SUM(impressions), 0) AS position FROM search_pages WHERE date BETWEEN ? AND ? GROUP BY page`)
      .bind(w.start, w.end).all().then((r) => r.results);
    out.search = {
      days: covered.n,
      last: await totals(weeks.last), prior: await totals(weeks.prior),
      queriesLast: await byQuery(weeks.last), queriesPrior: await byQuery(weeks.prior),
      queriesFour: await byQuery(four, 'HAVING SUM(impressions) >= 40'),
      pagesLast: await byPage(weeks.last), pagesPrior: await byPage(weeks.prior),
    };
  }
  const ga4 = await env.DB.prepare("SELECT COUNT(*) AS n FROM seo_synced WHERE source = 'ga4' AND date BETWEEN ? AND ?").bind(weeks.last.start, weeks.last.end).first();
  if (ga4.n) {
    const ch = (w) => env.DB.prepare(`SELECT channel, SUM(sessions) AS sessions, SUM(engaged_sessions) AS engaged, SUM(engagement_seconds) AS seconds,
      SUM(key_events) AS key_events, SUM(revenue_cents) AS revenue_cents FROM ga4_channels WHERE date BETWEEN ? AND ? GROUP BY channel ORDER BY sessions DESC`)
      .bind(w.start, w.end).all().then((r) => r.results);
    out.ga4 = {
      days: ga4.n,
      channelsLast: await ch(weeks.last), channelsPrior: await ch(weeks.prior),
      organicPages: (await env.DB.prepare(`SELECT page, SUM(sessions) AS sessions, SUM(engaged_sessions) AS engaged, SUM(key_events) AS key_events,
        SUM(revenue_cents) AS revenue_cents FROM ga4_organic_pages WHERE date BETWEEN ? AND ? GROUP BY page ORDER BY sessions DESC LIMIT 8`)
        .bind(weeks.last.start, weeks.last.end).all()).results,
    };
  }
  return out;
}

// The digest's search_google and ga4 facts. helpers: { change, pct, money }.
export function seoFacts(env, s, { change, pct, money }) {
  const out = {};
  const rate = (a, b) => (b ? pct(a / b) : 'n/a');
  const pos = (x) => (x == null ? 'n/a' : Math.round(x * 10) / 10);
  if (s.search) {
    const { last: l, prior: p } = s.search;
    const priorQ = new Map(s.search.queriesPrior.map((q) => [q.query, q]));
    const priorP = new Map(s.search.pagesPrior.map((q) => [q.page, q]));
    const split = (qs) => qs.reduce((a, q) => (isBranded(env, q.query) ? (a.branded += q.clicks) : (a.other += q.clicks), a), { branded: 0, other: 0 });
    const bl = split(s.search.queriesLast);
    const bp = split(s.search.queriesPrior);
    const lastQ = new Map(s.search.queriesLast.map((q) => [q.query, q]));
    const row = (q) => {
      const b = priorQ.get(q.query) || { clicks: 0, impressions: 0, position: null };
      return { query: q.query, branded: isBranded(env, q.query), clicks: q.clicks, prior_week_clicks: b.clicks, clicks_change: change(q.clicks, b.clicks),
        impressions: q.impressions, ctr: rate(q.clicks, q.impressions), position: pos(q.position), prior_week_position: pos(b.position) };
    };
    out.search_google = {
      days_covered: s.search.days,
      clicks: l.clicks || 0, impressions: l.impressions || 0, ctr: rate(l.clicks, l.impressions), average_position: pos(l.position),
      prior_week_clicks: p.clicks || 0, prior_week_impressions: p.impressions || 0, prior_week_ctr: rate(p.clicks, p.impressions), prior_week_average_position: pos(p.position),
      clicks_change: change(l.clicks || 0, p.clicks || 0), impressions_change: change(l.impressions || 0, p.impressions || 0),
      branded_search_clicks: bl.branded, non_branded_search_clicks: bl.other, prior_week_branded_search_clicks: bp.branded, prior_week_non_branded_search_clicks: bp.other,
      brand_terms: brandTerms(env),
      top_queries: [...s.search.queriesLast].sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions).slice(0, 10).map(row),
      top_non_branded_queries: s.search.queriesLast.filter((q) => !isBranded(env, q.query)).sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions).slice(0, 8).map(row),
      biggest_gains: s.search.queriesLast.map(row).filter((q) => q.clicks - q.prior_week_clicks >= 3).sort((a, b) => (b.clicks - b.prior_week_clicks) - (a.clicks - a.prior_week_clicks)).slice(0, 5),
      biggest_drops: s.search.queriesPrior.filter((q) => q.clicks >= 3)
        .map((q) => row(lastQ.get(q.query) || { query: q.query, clicks: 0, impressions: 0, position: null }))
        .filter((q) => q.prior_week_clicks - q.clicks >= 3).sort((a, b) => (b.prior_week_clicks - b.clicks) - (a.prior_week_clicks - a.clicks)).slice(0, 5),
      // Seen often but rarely clicked, ranking on the edge of page one: the cheapest SEO wins.
      ranking_opportunities_last_4_weeks: s.search.queriesFour
        .filter((q) => !isBranded(env, q.query) && q.position >= 4 && q.position <= 20)
        .sort((a, b) => b.impressions - a.impressions).slice(0, 8)
        .map((q) => ({ query: q.query, impressions: q.impressions, clicks: q.clicks, ctr: rate(q.clicks, q.impressions), position: pos(q.position) })),
      top_pages: [...s.search.pagesLast].sort((a, b) => b.clicks - a.clicks).slice(0, 8).map((q) => {
        const b = priorP.get(q.page) || { clicks: 0 };
        return { page: q.page, clicks: q.clicks, prior_week_clicks: b.clicks, clicks_change: change(q.clicks, b.clicks), impressions: q.impressions, ctr: rate(q.clicks, q.impressions), position: pos(q.position) };
      }),
    };
  }
  if (s.ga4) {
    const prior = new Map(s.ga4.channelsPrior.map((c) => [c.channel, c]));
    const all = s.ga4.channelsLast.reduce((a, c) => ({ sessions: a.sessions + c.sessions, engaged: a.engaged + c.engaged }), { sessions: 0, engaged: 0 });
    out.ga4 = {
      days_covered: s.ga4.days,
      site_engagement_rate: rate(all.engaged, all.sessions),
      channels: s.ga4.channelsLast.slice(0, 8).map((c) => {
        const b = prior.get(c.channel) || { sessions: 0 };
        return { channel: c.channel, sessions: c.sessions, prior_week_sessions: b.sessions, sessions_change: change(c.sessions, b.sessions),
          engagement_rate: rate(c.engaged, c.sessions), average_engagement_seconds_per_session: c.sessions ? Math.round(c.seconds / c.sessions) : 0,
          key_events: c.key_events, ga4_revenue: money(c.revenue_cents) };
      }),
      organic_search_landing_pages: s.ga4.organicPages.map((p) => ({ page: p.page, sessions: p.sessions, engagement_rate: rate(p.engaged, p.sessions), key_events: p.key_events, ga4_revenue: money(p.revenue_cents) })),
    };
  }
  return out;
}

// Flags for the digest's "Worth a look".
export function seoFlags(f) {
  const out = [];
  const opp = f.search_google?.ranking_opportunities_last_4_weeks?.[0];
  if (opp && opp.impressions >= 200) {
    out.push(`SEO: "${opp.query}" was seen ${opp.impressions} times in Google in 4 weeks at position ${opp.position} but clicked ${opp.clicks} times (a page aimed at that search could move it onto page one)`);
  }
  return out;
}
