// Meta ad-level (creative) detail for the weekly digest: each ad's spend, reach and click metrics and
// Meta's own purchase count, for both digest weeks, joined to the orders the bell tracked from it.
// Same credentials as the spend sync (META_ACCESS_TOKEN + META_AD_ACCOUNT_ID).

const PURCHASE_ACTIONS = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];
const pick = (list) => {
  for (const type of PURCHASE_ACTIONS) {
    const a = (list || []).find((x) => x.action_type === type);
    if (a) return Number(a.value) || 0;
  }
  return 0;
};

async function adInsights(env, since, until) {
  const account = String(env.META_AD_ACCOUNT_ID).replace(/^act_/, '');
  const params = new URLSearchParams({
    level: 'ad',
    fields: 'ad_id,ad_name,adset_name,campaign_name,spend,impressions,reach,frequency,inline_link_clicks,ctr,cpc,cpm,actions,action_values',
    time_range: JSON.stringify({ since, until }),
    limit: '500',
    access_token: env.META_ACCESS_TOKEN,
  });
  let url = `https://graph.facebook.com/${env.META_API_VERSION || 'v23.0'}/act_${account}/insights?${params}`;
  const rows = [];
  for (let page = 0; url && page < 20; page++) {
    const r = await fetch(url);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`Meta API ${r.status}: ${j.error?.message || 'no details'}`);
    rows.push(...(j.data || []));
    url = j.paging?.next || null;
  }
  return rows.map((d) => ({
    id: String(d.ad_id), name: d.ad_name || String(d.ad_id), adset: d.adset_name || '', campaign: d.campaign_name || '',
    spendCents: Math.round((Number(d.spend) || 0) * 100), impressions: Number(d.impressions) || 0,
    frequency: Number(d.frequency) || 0, linkClicks: Number(d.inline_link_clicks) || 0,
    ctr: Number(d.ctr) || 0, cpcCents: Math.round((Number(d.cpc) || 0) * 100), cpmCents: Math.round((Number(d.cpm) || 0) * 100),
    metaPurchases: pick(d.actions), metaRevenueCents: Math.round(pick(d.action_values) * 100),
  }));
}

// Bell-tracked Meta orders per week, keyed by every tag an ad might appear under (term or content, lowercased).
async function trackedByTag(env, w) {
  const { results } = await env.DB.prepare(
    `SELECT term, content, total_cents FROM orders WHERE local_date BETWEEN ? AND ? AND source = 'meta'`,
  ).bind(w.start, w.end).all();
  return results;
}

function attach(ads, orders) {
  for (const a of ads) { a.orders = 0; a.revenueCents = 0; }
  const byKey = new Map();
  for (const a of ads) for (const k of [a.id, a.name]) if (k) byKey.set(String(k).toLowerCase(), a);
  for (const o of orders) {
    const ad = [o.term, o.content].map((t) => t && byKey.get(String(t).toLowerCase())).find(Boolean);
    if (ad) { ad.orders++; ad.revenueCents += o.total_cents; }
  }
  return ads;
}

// Formatted facts: the top ads by spend last week (with the week before), and rule-based flags.
export async function metaAdFacts(env, weeks, { money, change, pct }) {
  if (!env.META_ACCESS_TOKEN || !env.META_AD_ACCOUNT_ID) return {};
  const [last, prior, lastOrders, priorOrders] = await Promise.all([
    adInsights(env, weeks.last.start, weeks.last.end),
    adInsights(env, weeks.prior.start, weeks.prior.end),
    trackedByTag(env, weeks.last),
    trackedByTag(env, weeks.prior),
  ]);
  attach(last, lastOrders);
  attach(prior, priorOrders);
  const before = new Map(prior.map((a) => [a.id, a]));
  const roas = (rev, spend) => (spend ? `${(rev / spend).toFixed(2)}x` : 'n/a');
  const top = last.filter((a) => a.spendCents > 0).sort((a, b) => b.spendCents - a.spendCents).slice(0, 10);

  const flags = [];
  for (const a of top) {
    const p = before.get(a.id);
    if (a.frequency >= 3 && p && p.ctr && a.ctr <= p.ctr * 0.75) {
      flags.push(`Possible creative fatigue: "${a.name}" is shown ${a.frequency.toFixed(1)} times per person and its click-through fell to ${a.ctr.toFixed(2)}% from ${p.ctr.toFixed(2)}%`);
    }
    if (a.spendCents >= 5000 && a.linkClicks >= 50 && a.orders === 0) {
      flags.push(`Clicks but no tracked orders: "${a.name}" got ${a.linkClicks} link clicks for ${money(a.spendCents)} and 0 orders the bell tracked (check its landing page and links' tags)`);
    }
    if (a.orders >= 2 && a.spendCents && a.revenueCents / a.spendCents >= 2) {
      flags.push(`Ad to scale: "${a.name}" returned ${roas(a.revenueCents, a.spendCents)} on ${money(a.spendCents)}, ${a.orders} tracked orders`);
    }
  }
  return {
    meta_ads: top.map((a) => {
      const p = before.get(a.id);
      return {
        ad: a.name, ad_set: a.adset, campaign: a.campaign,
        spend: money(a.spendCents), spend_change: change(a.spendCents, p?.spendCents || 0),
        impressions: a.impressions, frequency: a.frequency.toFixed(2), link_clicks: a.linkClicks,
        ctr: `${a.ctr.toFixed(2)}%`, prior_week_ctr: p ? `${p.ctr.toFixed(2)}%` : 'n/a',
        cpc: money(a.cpcCents), cpm: money(a.cpmCents),
        tracked_orders: a.orders, tracked_revenue: money(a.revenueCents), tracked_roas: roas(a.revenueCents, a.spendCents),
        meta_reported_purchases: a.metaPurchases, meta_reported_revenue: money(a.metaRevenueCents),
      };
    }),
    meta_ads_covered: { ads_with_spend: last.filter((a) => a.spendCents > 0).length, shown: top.length,
      tracked_meta_orders_matched_to_an_ad: pct(lastOrders.length ? last.reduce((n, a) => n + a.orders, 0) / lastOrders.length : 0) },
    meta_ad_flags: flags.slice(0, 6),
  };
}
