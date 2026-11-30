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
  PRIMARY KEY (platform, date, campaign_id)
)`;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const COLS = 8;
const BATCH = Math.floor(100 / COLS); // D1 allows up to 100 bound values per statement

// Inserts or replaces spend rows: [{ date, campaign_id, campaign_name, spend (dollars), impressions, clicks }].
export async function saveSpend(env, platform, rows) {
  await env.DB.prepare(SPEND_SCHEMA).run();
  const now = new Date().toISOString();
  const clean = rows.map((r) => {
    if (!YMD.test(String(r.date))) throw new Error(`bad date "${r.date}" (expected YYYY-MM-DD)`);
    if (r.campaign_id == null || r.campaign_id === '') throw new Error(`missing campaign_id on ${r.date}`);
    const spend = Number(r.spend);
    if (!Number.isFinite(spend) || spend < 0) throw new Error(`bad spend "${r.spend}" for campaign ${r.campaign_id}`);
    return [platform, r.date, String(r.campaign_id), r.campaign_name ? String(r.campaign_name) : null,
      Math.round(spend * 100), Number(r.impressions) || 0, Number(r.clicks) || 0, now];
  });
  for (let i = 0; i < clean.length; i += BATCH) {
    const chunk = clean.slice(i, i + BATCH);
    await env.DB.prepare(
      `INSERT INTO ad_spend (platform, date, campaign_id, campaign_name, spend_cents, impressions, clicks, updated_at)
       VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
       ON CONFLICT(platform, date, campaign_id) DO UPDATE SET campaign_name = excluded.campaign_name,
         spend_cents = excluded.spend_cents, impressions = excluded.impressions, clicks = excluded.clicks,
         updated_at = excluded.updated_at`,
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

// Pulls daily campaign spend from Meta's Marketing API for since..until (inclusive) and saves it.
export async function syncMetaSpend(env, since, until) {
  if (!env.META_ACCESS_TOKEN || !env.META_AD_ACCOUNT_ID) return { skipped: 'Meta not connected' };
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
  await env.DB.prepare(SPEND_SCHEMA).run();
  const [{ results: spend }, { results: orders }] = await Promise.all([
    env.DB.prepare(`SELECT platform, campaign_id, MAX(campaign_name) AS campaign_name, SUM(spend_cents) AS cents,
        SUM(impressions) AS impressions, SUM(clicks) AS clicks
      FROM ad_spend WHERE date BETWEEN ? AND ? GROUP BY platform, campaign_id`).bind(w.start, w.end).all(),
    env.DB.prepare(`SELECT source, medium, campaign, COUNT(*) AS n, SUM(total_cents) AS cents
      FROM orders WHERE local_date BETWEEN ? AND ? GROUP BY source, medium, campaign`).bind(w.start, w.end).all(),
  ]);

  const platforms = {};
  const plat = (p) => (platforms[p] ??= { spendCents: 0, orders: 0, revenueCents: 0 });
  for (const s of spend) plat(s.platform).spendCents += s.cents;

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
