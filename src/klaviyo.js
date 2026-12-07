// Klaviyo email performance for the weekly digest: campaign and flow stats for one week, read-only.
// Needs KLAVIYO_API_KEY (a read-only private key) and KLAVIYO_CONVERSION_METRIC_ID (Shopify's "Placed Order").

const REVISION = '2025-07-15';
const STATS = ['recipients', 'opens_unique', 'clicks_unique', 'open_rate', 'click_rate', 'conversions', 'conversion_value'];

export async function klaviyo(env, path, body) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`https://a.klaviyo.com/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Klaviyo-API-Key ${env.KLAVIYO_API_KEY}`,
        revision: REVISION,
        accept: 'application/vnd.api+json',
        ...(body ? { 'content-type': 'application/vnd.api+json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Reporting endpoints allow only a couple of calls a minute: wait once if Klaviyo asks us to.
    if (r.status === 429 && attempt === 0) {
      const wait = Math.min(Number(r.headers.get('retry-after')) || 30, 60);
      await new Promise((res) => setTimeout(res, wait * 1000));
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Klaviyo ${r.status}: ${j.errors?.[0]?.detail || 'no details'}`);
    return j;
  }
}

async function valuesReport(env, kind, timeframe) {
  const j = await klaviyo(env, `${kind}-values-reports/`, {
    data: {
      type: `${kind}-values-report`,
      attributes: {
        statistics: STATS,
        timeframe,
        conversion_metric_id: env.KLAVIYO_CONVERSION_METRIC_ID,
        filter: 'equals(send_channel,"email")',
      },
    },
  });
  return j.data?.attributes?.results || [];
}

async function names(env, type, ids) {
  const out = new Map();
  for (const id of ids) {
    try {
      const j = await klaviyo(env, `${type}s/${id}/?fields%5B${type}%5D=name`);
      out.set(id, j.data?.attributes?.name || id);
    } catch {
      out.set(id, id);
    }
  }
  return out;
}

// One row per campaign (and per flow) sent in the week, summed across its messages.
function rollUp(results, idKey) {
  const by = new Map();
  for (const r of results) {
    const id = r.groupings?.[idKey];
    if (!id) continue;
    const s = r.statistics || {};
    const t = by.get(id) || { id, recipients: 0, opens: 0, clicks: 0, conversions: 0, conversionValue: 0 };
    t.recipients += s.recipients || 0;
    t.opens += s.opens_unique || 0;
    t.clicks += s.clicks_unique || 0;
    t.conversions += s.conversions || 0;
    t.conversionValue += s.conversion_value || 0;
    by.set(id, t);
  }
  return [...by.values()];
}

// { campaigns: [...], flows: [...] } for start..end (ISO instants), or { skipped } if not connected.
export async function emailWeek(env, startIso, endIso) {
  if (!env.KLAVIYO_API_KEY || !env.KLAVIYO_CONVERSION_METRIC_ID) {
    return { skipped: `Klaviyo not connected (${['KLAVIYO_API_KEY', 'KLAVIYO_CONVERSION_METRIC_ID'].filter((n) => !env[n]).join(' and ')} missing)` };
  }
  const timeframe = { start: startIso, end: endIso };
  const campaigns = rollUp(await valuesReport(env, 'campaign', timeframe), 'campaign_id');
  const flows = rollUp(await valuesReport(env, 'flow', timeframe), 'flow_id')
    .sort((a, b) => b.conversionValue - a.conversionValue || b.recipients - a.recipients).slice(0, 5);
  const [campaignNames, flowNames] = await Promise.all([
    names(env, 'campaign', campaigns.map((c) => c.id)),
    names(env, 'flow', flows.map((f) => f.id)),
  ]);
  campaigns.forEach((c) => { c.name = campaignNames.get(c.id); });
  flows.forEach((f) => { f.name = flowNames.get(f.id); });
  return { campaigns, flows };
}

// Site funnel, list growth and Skio subscription events from Klaviyo's event counts. Metrics are found by
// name; for store events, the Shopify integration's copy wins when Klaviyo has more than one with that name.
const SITE_METRICS = {
  viewed_product: 'Viewed Product',
  added_to_cart: 'Added to Cart',
  checkout_started: 'Checkout Started',
  placed_order: 'Placed Order',
  email_subscribes: 'Subscribed to Email Marketing',
  email_unsubscribes: 'Unsubscribed from Email Marketing',
  sms_subscribes: 'Subscribed to Text Messaging Marketing',
  // Skio (subscriptions) sends these to Klaviyo
  sub_new: 'Skio: New Subscription Created',
  sub_cancelled: 'Skio: Subscription Cancelled',
  sub_renewed: 'Skio: Subscription Renewed',
  sub_billing_failed: 'Skio: Billing Attempt Failed',
  sub_paused: 'Skio: Subscription Paused',
  sub_skipped: 'Skio: Subscription Skipped',
  sub_reactivated: 'Skio: Subscription Reactivated',
};

async function metricIds(env) {
  const all = [];
  let path = 'metrics/?fields%5Bmetric%5D=name,integration';
  for (let page = 0; path && page < 10; page++) {
    const j = await klaviyo(env, path);
    all.push(...(j.data || []));
    const next = j.links?.next;
    path = next ? next.replace('https://a.klaviyo.com/api/', '') : null;
  }
  const ids = {};
  for (const [key, name] of Object.entries(SITE_METRICS)) {
    const matches = all.filter((m) => m.attributes?.name === name);
    const pick = matches.find((m) => m.attributes?.integration?.name === 'Shopify') || matches[0];
    if (pick) ids[key] = pick.id;
  }
  return ids;
}

const addDays = (ymd, n) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

// Daily counts for one metric from startYmd (inclusive) to endYmd (exclusive), as { 'YYYY-MM-DD': n } in store time.
async function dailyCounts(env, metricId, startYmd, endYmd, tz) {
  const j = await klaviyo(env, 'metric-aggregates/', {
    data: {
      type: 'metric-aggregate',
      attributes: {
        metric_id: metricId,
        measurements: ['count'],
        interval: 'day',
        timezone: tz,
        filter: [`greater-or-equal(datetime,${startYmd}T00:00:00)`, `less-than(datetime,${endYmd}T00:00:00)`],
      },
    },
  });
  const dates = j.data?.attributes?.dates || [];
  const counts = j.data?.attributes?.data?.[0]?.measurements?.count || [];
  const byDay = {};
  dates.forEach((d, i) => {
    // Each bucket starts at local midnight; its date part in store time is the day it counts.
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
    byDay[day] = (byDay[day] || 0) + (counts[i] || 0);
  });
  return byDay;
}

// { last, prior, four_weeks } totals per metric key for the digest weeks (four_weeks = the last four full
// weeks), or { skipped }. One request per metric covers all four weeks.
export async function siteWeeks(env, weeks, tz) {
  if (!env.KLAVIYO_API_KEY) return { skipped: 'Klaviyo not connected' };
  const ids = await metricIds(env);
  const start = addDays(weeks.last.start, -21);
  const end = addDays(weeks.last.end, 1);
  const out = { last: {}, prior: {}, four_weeks: {} };
  for (const [key, id] of Object.entries(ids)) {
    const byDay = await dailyCounts(env, id, start, end, tz);
    const sum = (from, to) => Object.entries(byDay).filter(([d]) => d >= from && d <= to).reduce((n, [, c]) => n + c, 0);
    out.last[key] = sum(weeks.last.start, weeks.last.end);
    out.prior[key] = sum(weeks.prior.start, weeks.prior.end);
    out.four_weeks[key] = sum(start, weeks.last.end);
  }
  return out;
}
