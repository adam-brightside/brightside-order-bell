// Ad spend per platform, campaign and day, for ROAS in the weekly digest.
// Meta is pulled from its Marketing API; Google Ads (via a Google Ads script) and anything else
// (e.g. Vibe) push rows to POST /ingest/spend.

export const SPEND_SCHEMA = `CREATE TABLE IF NOT EXISTS ad_spend (
  platform      TEXT NOT NULL,     -- meta | google | vibe | ...
  date          TEXT NOT NULL,     -- YYYY-MM-DD in the ad account's time zone
  campaign_id   TEXT NOT NULL,
  campaign_name TEXT,
  spend_cents   INTEGER NOT NULL,
  impressions   INTEGER,
  clicks        INTEGER,
  updated_at    TEXT,
  platform_purchases     INTEGER,  -- purchases the platform itself credits to the ads (e.g. Vibe's pixel)
  platform_revenue_cents INTEGER,
  extra         TEXT,              -- JSON of other platform metrics (e.g. households reached)
  PRIMARY KEY (platform, date, campaign_id)
)`;

// Creates the table, and adds columns added after it first shipped.
let spendSchemaChecked = false;
async function ensureSpendSchema(env) {
  if (spendSchemaChecked) return;
  await env.DB.prepare(SPEND_SCHEMA).run();
  const { results } = await env.DB.prepare('PRAGMA table_info(ad_spend)').all();
  for (const [col, type] of [['platform_purchases', 'INTEGER'], ['platform_revenue_cents', 'INTEGER'], ['extra', 'TEXT']]) {
    if (!results.some((c) => c.name === col)) await env.DB.prepare(`ALTER TABLE ad_spend ADD COLUMN ${col} ${type}`).run();
  }
  spendSchemaChecked = true;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const COLS = 11;
const BATCH = Math.floor(100 / COLS); // D1 allows up to 100 bound values per statement

// Inserts or replaces spend rows: [{ date, campaign_id, campaign_name, spend (dollars), impressions, clicks,
// and optionally platform_purchases, platform_revenue (dollars), extra (object) }].
export async function saveSpend(env, platform, rows) {
  await ensureSpendSchema(env);
  const now = new Date().toISOString();
  const clean = rows.map((r) => {
    if (!YMD.test(String(r.date))) throw new Error(`bad date "${r.date}" (expected YYYY-MM-DD)`);
    if (r.campaign_id == null || r.campaign_id === '') throw new Error(`missing campaign_id on ${r.date}`);
    const spend = Number(r.spend);
    if (!Number.isFinite(spend) || spend < 0) throw new Error(`bad spend "${r.spend}" for campaign ${r.campaign_id}`);
    return [platform, r.date, String(r.campaign_id), r.campaign_name ? String(r.campaign_name) : null,
      Math.round(spend * 100), Number(r.impressions) || 0, Number(r.clicks) || 0, now,
      r.platform_purchases == null ? null : Math.round(Number(r.platform_purchases) || 0),
      r.platform_revenue == null ? null : Math.round((Number(r.platform_revenue) || 0) * 100),
      r.extra ? JSON.stringify(r.extra) : null];
  });
  for (let i = 0; i < clean.length; i += BATCH) {
    const chunk = clean.slice(i, i + BATCH);
    await env.DB.prepare(
      `INSERT INTO ad_spend (platform, date, campaign_id, campaign_name, spend_cents, impressions, clicks, updated_at,
         platform_purchases, platform_revenue_cents, extra)
       VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
       ON CONFLICT(platform, date, campaign_id) DO UPDATE SET campaign_name = excluded.campaign_name,
         spend_cents = excluded.spend_cents, impressions = excluded.impressions, clicks = excluded.clicks,
         updated_at = excluded.updated_at, platform_purchases = excluded.platform_purchases,
         platform_revenue_cents = excluded.platform_revenue_cents, extra = excluded.extra`,
    ).bind(...chunk.flat()).run();
  }
  return clean.length;
}

// POST /ingest/spend with header x-ingest-key and body { platform, rows: [...] } (see saveSpend).
export async function handleSpendIngest(request, env) {
  if (!env.INGEST_KEY || request.headers.get('x-ingest-key') !== env.INGEST_KEY) {
    return new Response('Unauthorized', { status: 401 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('Body must be JSON: { "platform": "google", "rows": [...] }', { status: 400 });
  }
  const platform = String(body?.platform || '').toLowerCase();
  if (!/^[a-z0-9_-]{2,20}$/.test(platform) || !Array.isArray(body.rows)) {
    return new Response('Body must be JSON: { "platform": "google", "rows": [...] }', { status: 400 });
  }
  try {
    const n = await saveSpend(env, platform, body.rows);
    return new Response(`Saved ${n} ${platform} spend rows.`);
  } catch (e) {
    return new Response(`Rejected: ${e.message}`, { status: 400 });
  }
}

// "not connected (X is missing)" naming the settings that aren't there, for the check commands.
export const notConnected = (env, what, names) =>
  `${what} not connected (${names.filter((n) => !env[n]).join(' and ')} ${names.filter((n) => !env[n]).length > 1 ? 'are' : 'is'} missing)`;

// Pulls daily campaign spend from Meta's Marketing API for since..until (inclusive) and saves it.
export async function syncMetaSpend(env, since, until) {
  if (!env.META_ACCESS_TOKEN || !env.META_AD_ACCOUNT_ID) return { skipped: notConnected(env, 'Meta', ['META_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID']) };
  const account = String(env.META_AD_ACCOUNT_ID).replace(/^act_/, '');
  const params = new URLSearchParams({
    level: 'campaign',
    fields: 'campaign_id,campaign_name,spend,impressions,clicks',
    time_range: JSON.stringify({ since, until }),
    time_increment: '1',
    limit: '500',
    access_token: env.META_ACCESS_TOKEN,
  });
  let url = `https://graph.facebook.com/${env.META_API_VERSION || 'v23.0'}/act_${account}/insights?${params}`;
  const rows = [];
  for (let page = 0; url && page < 20; page++) {
    const r = await fetch(url);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`Meta API ${r.status}: ${j.error?.message || 'no details'}`);
    for (const d of j.data || []) {
      rows.push({ date: d.date_start, campaign_id: d.campaign_id, campaign_name: d.campaign_name,
        spend: d.spend, impressions: d.impressions, clicks: d.clicks });
    }
    url = j.paging?.next || null;
  }
  return { saved: await saveSpend(env, 'meta', rows) };
}

// Which ad platform a bell-attributed order belongs to, from its (normalized) source and medium.
const ORGANIC = new Set(['organic', 'organic-shopping', 'product_sync', 'referral', 'social', 'email', 'sms', '(none)', '(not set)']);
export function platformOf(source, medium) {
  if (ORGANIC.has(medium)) return null;
  if (source === 'meta') return 'meta';
  if (source === 'google' || source === 'youtube') return 'google';
  if (['vibe', 'tiktok', 'bing', 'reddit', 'pinterest', 'snapchat'].includes(source)) return source;
  return null;
}

// Spend per platform and campaign for a week, joined to the bell's orders for that week.
export async function spendWeek(env, w) {
  await ensureSpendSchema(env);
  const [{ results: spend }, { results: orders }] = await Promise.all([
    env.DB.prepare(`SELECT platform, campaign_id, MAX(campaign_name) AS campaign_name, SUM(spend_cents) AS cents,
        SUM(impressions) AS impressions, SUM(clicks) AS clicks,
        SUM(platform_purchases) AS platform_purchases, SUM(platform_revenue_cents) AS platform_revenue_cents
      FROM ad_spend WHERE date BETWEEN ? AND ? GROUP BY platform, campaign_id`).bind(w.start, w.end).all(),
    env.DB.prepare(`SELECT source, medium, campaign, COUNT(*) AS n, SUM(total_cents) AS cents
      FROM orders WHERE local_date BETWEEN ? AND ? GROUP BY source, medium, campaign`).bind(w.start, w.end).all(),
  ]);

  const platforms = {};
  const plat = (p) => (platforms[p] ??= { spendCents: 0, orders: 0, revenueCents: 0, impressions: 0, platformPurchases: null, platformRevenueCents: null });
  for (const s of spend) {
    const p = plat(s.platform);
    p.spendCents += s.cents;
    p.impressions += s.impressions || 0;
    if (s.platform_purchases != null) {
      p.platformPurchases = (p.platformPurchases || 0) + s.platform_purchases;
      p.platformRevenueCents = (p.platformRevenueCents || 0) + (s.platform_revenue_cents || 0);
    }
  }

  // A bell order matches a spend campaign when its utm_campaign is the campaign's name or ID.
  const campaigns = spend.map((s) => ({ ...s, orders: 0, revenueCents: 0 }));
  const byKey = new Map();
  for (const c of campaigns) {
    byKey.set(`${c.platform}|${String(c.campaign_id).toLowerCase()}`, c);
    if (c.campaign_name) byKey.set(`${c.platform}|${c.campaign_name.toLowerCase()}`, c);
  }
  const untagged = []; // paid orders whose campaign matches no spend row: tagging gaps
  for (const o of orders) {
    const p = platformOf(o.source, o.medium);
    if (!p) continue;
    plat(p).orders += o.n;
    plat(p).revenueCents += o.cents;
    const c = o.campaign && byKey.get(`${p}|${String(o.campaign).toLowerCase()}`);
    if (c) { c.orders += o.n; c.revenueCents += o.cents; } else untagged.push({ platform: p, campaign: o.campaign || '(no campaign)', orders: o.n, revenueCents: o.cents });
  }
  return { platforms, campaigns, untagged };
}
