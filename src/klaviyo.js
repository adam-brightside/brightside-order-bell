// Klaviyo email performance for the weekly digest: campaign and flow stats for one week, read-only.
// Needs KLAVIYO_API_KEY (a read-only private key) and KLAVIYO_CONVERSION_METRIC_ID (Shopify's "Placed Order").

const REVISION = '2025-07-15';
const STATS = ['recipients', 'opens_unique', 'clicks_unique', 'open_rate', 'click_rate', 'conversions', 'conversion_value'];

async function klaviyo(env, path, body) {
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
  if (!env.KLAVIYO_API_KEY || !env.KLAVIYO_CONVERSION_METRIC_ID) return { skipped: 'Klaviyo not connected' };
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
