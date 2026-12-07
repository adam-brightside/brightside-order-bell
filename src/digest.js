// Weekly digest: last full week (Mon–Sun, store time zone) vs the week before, posted to Slack
// with a few bullets of commentary from Claude. Only the computed numbers below are sent to the API.

import Anthropic from '@anthropic-ai/sdk';
import { slackApi, esc, money } from './slack.js';
import { periodStarts, localParts, zonedTime } from './dashboard.js';
import { syncMetaSpend, spendWeek } from './spend.js';
import { emailWeek, siteWeeks } from './klaviyo.js';
import { syncTraffic, trafficWeek } from './traffic.js';
import { relabelCantripEmail } from './cantrip.js';
import { seoWeeks, seoFacts, seoFlags } from './seo.js';
import { orderInsights } from './insights.js';
import { buyerFacts } from './outersignal.js';
import { getBrief } from './brief.js';
import { metaAdFacts } from './meta-ads.js';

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
  const notes = [];
  // Refresh Meta spend first so this week's numbers are complete; Google and others push theirs.
  const sync = await syncMetaSpend(env, weeks.prior.start, weeks.last.end).catch((e) => ({ error: e.message }));
  if (sync.error) notes.push(`Meta spend could not be refreshed (${sync.error}); Meta figures may be incomplete.`);
  // Shopify's site sessions for both weeks (skipped quietly when the app can't read reports yet).
  const trafficSync = await syncTraffic(env, weeks.prior.start, weeks.last.end, { skipStored: true }).catch((e) => ({ error: e.message }));
  await relabelCantripEmail(env).catch((e) => console.warn(`Cantrip relabel: ${e.message}`));
  const traffic = {
    last: await trafficWeek(env, weeks.last).catch(() => null),
    prior: await trafficWeek(env, weeks.prior).catch(() => null),
  };
  if (trafficSync.error && !/read_reports|access denied/i.test(trafficSync.error)) {
    notes.push(`Shopify site traffic could not be fully refreshed (${trafficSync.error})${traffic.last ? '; visit figures may be incomplete' : ''}.`);
  }
  const money_ = (cents) => money(cents, env.CURRENCY || 'USD');
  const [spendLast, spendPrior, email, emailOrders, site, insights, buyers, metaAds] = await Promise.all([
    spendWeek(env, weeks.last),
    spendWeek(env, weeks.prior),
    emailWeek(env, new Date(zonedTime(weeks.last.start, 0, tz)).toISOString(),
      new Date(zonedTime(addDays(weeks.last.end, 1), 0, tz)).toISOString()).catch((e) => ({ error: e.message })),
    env.DB.prepare(`SELECT LOWER(campaign) AS k, COUNT(*) AS n, SUM(total_cents) AS cents FROM orders
      WHERE local_date BETWEEN ? AND ? AND source = 'klaviyo' AND campaign IS NOT NULL GROUP BY k`)
      .bind(weeks.last.start, weeks.last.end).all().then((r) => new Map(r.results.map((x) => [x.k, x]))),
    siteWeeks(env, weeks, tz).catch((e) => ({ error: e.message })),
    orderInsights(env, weeks, { money: money_, change, pct }),
    buyerFacts(env, weeks, { money: money_, pct }),
    metaAdFacts(env, weeks, { money: money_, change, pct }).catch((e) => ({ error: e.message })),
  ]);
  if (metaAds.error) notes.push(`Meta ad-level detail could not be loaded (${metaAds.error}).`);
  if (email.error) notes.push(`Klaviyo email stats could not be loaded (${email.error}).`);
  if (site.error) notes.push(`Klaviyo site and list stats could not be loaded (${site.error}).`);
  const trend = await weeklyTrend(env, weeks);
  const seo = seoFacts(env, await seoWeeks(env, weeks).catch((e) => {
    notes.push(`Google search and GA4 figures could not be loaded (${e.message}).`);
    return {};
  }), { change, pct, money: money_ });
  return { weeks, last, prior, channels, campaigns, ads, spend: { last: spendLast, prior: spendPrior }, email, emailOrders,
    site, traffic, seo, insights, buyers, metaAds: metaAds.error ? {} : metaAds, trend, notes, currency: env.CURRENCY || 'USD' };
}

const TREND_WEEKS = 6;

// Orders, revenue and ad spend for each of the last TREND_WEEKS full weeks, oldest first.
async function weeklyTrend(env, weeks) {
  const out = [];
  for (let i = TREND_WEEKS - 1; i >= 0; i--) {
    const w = { start: addDays(weeks.last.start, -7 * i), end: addDays(weeks.last.end, -7 * i) };
    const [o, s] = await Promise.all([
      weekTotals(env, w),
      env.DB.prepare('SELECT COALESCE(SUM(spend_cents), 0) AS cents FROM ad_spend WHERE date BETWEEN ? AND ?').bind(w.start, w.end).first(),
    ]);
    out.push({ start: w.start, orders: o.orders, cents: o.cents, spendCents: s.cents });
  }
  return out;
}

const pct = (x) => `${(Math.round(x * 1000) / 10).toFixed(1)}%`;
const roasOf = (revenueCents, spendCents) => (spendCents ? `${(revenueCents / spendCents).toFixed(2)}x` : 'n/a');

const withoutNotes = ({ insight_notes, ...rest }) => rest; // insight notes are merged into data_notes

// Shopify's own sessions: the whole visitor funnel, and visits and conversion by source.
function trafficFacts(t) {
  const l = t?.last;
  if (!l) return {};
  const p = t.prior || { sessions: 0, cart: 0, checkout: 0, completed: 0, channels: [] };
  const rate = (a, b) => (b ? pct(a / b) : 'n/a');
  const before = new Map(p.channels.map((c) => [c.channel, c]));
  const funnel = (w) => ({
    sessions: w.sessions, added_to_cart: w.cart, reached_checkout: w.checkout, completed_checkout: w.completed,
    visit_to_cart_rate: rate(w.cart, w.sessions), cart_to_checkout_rate: rate(w.checkout, w.cart),
    checkout_completion_rate: rate(w.completed, w.checkout), conversion_rate: rate(w.completed, w.sessions),
  });
  return {
    site_traffic: {
      days_covered: l.days,
      ...funnel(l),
      sessions_change: change(l.sessions, p.sessions),
      prior_week: funnel(p),
      by_source: l.channels.slice(0, 10).map((c) => {
        const b = before.get(c.channel) || { sessions: 0 };
        return { source: c.channel, sessions: c.sessions, prior_week_sessions: b.sessions, sessions_change: change(c.sessions, b.sessions),
          added_to_cart: c.cart, completed_checkout: c.completed, conversion_rate: rate(c.completed, c.sessions) };
      }),
      top_campaigns_by_visits: l.campaigns.map((c) => ({ campaign: c.campaign, source: c.channel, sessions: c.sessions,
        completed_checkout: c.completed, conversion_rate: rate(c.completed, c.sessions) })),
    },
  };
}

// Site funnel (product views -> cart -> checkout -> order) and list growth from Klaviyo's event counts.
function siteFacts(site) {
  if (!site || !site.last) return {};
  const { last: l, prior: p } = site;
  const rate = (a, b) => (b ? pct(a / b) : 'n/a');
  const out = {};
  if (l.viewed_product != null || l.added_to_cart != null) {
    out.site_funnel = {
      product_views: l.viewed_product ?? 'n/a', prior_week_product_views: p.viewed_product ?? 'n/a',
      add_to_carts: l.added_to_cart ?? 'n/a', prior_week_add_to_carts: p.added_to_cart ?? 'n/a',
      checkouts_started: l.checkout_started ?? 'n/a', prior_week_checkouts_started: p.checkout_started ?? 'n/a',
      orders_placed: l.placed_order ?? 'n/a', prior_week_orders_placed: p.placed_order ?? 'n/a',
      view_to_cart_rate: rate(l.added_to_cart, l.viewed_product), prior_week_view_to_cart_rate: rate(p.added_to_cart, p.viewed_product),
      cart_to_checkout_rate: rate(l.checkout_started, l.added_to_cart), prior_week_cart_to_checkout_rate: rate(p.checkout_started, p.added_to_cart),
      checkout_to_order_rate: rate(l.placed_order, l.checkout_started), prior_week_checkout_to_order_rate: rate(p.placed_order, p.checkout_started),
    };
  }
  if (l.sub_new != null || l.sub_renewed != null) {
    const f = site.four_weeks || {};
    const n = (x) => x ?? 0;
    const net = (w) => n(w.sub_new) + n(w.sub_reactivated) - n(w.sub_cancelled);
    out.subscriptions_skio = {
      new_subscriptions: n(l.sub_new), prior_week_new_subscriptions: n(p.sub_new),
      cancellations: n(l.sub_cancelled), prior_week_cancellations: n(p.sub_cancelled),
      net_change: net(l), prior_week_net_change: net(p),
      renewals: n(l.sub_renewed), prior_week_renewals: n(p.sub_renewed),
      failed_payments: n(l.sub_billing_failed), prior_week_failed_payments: n(p.sub_billing_failed),
      paused: n(l.sub_paused), skipped: n(l.sub_skipped), reactivated: n(l.sub_reactivated),
      last_4_weeks: {
        new_subscriptions: n(f.sub_new), cancellations: n(f.sub_cancelled), net_change: net(f),
        renewals: n(f.sub_renewed), failed_payments: n(f.sub_billing_failed),
        failed_payment_share: rate(n(f.sub_billing_failed), n(f.sub_renewed) + n(f.sub_billing_failed)),
        cancellations_per_new: rate(n(f.sub_cancelled), n(f.sub_new)),
      },
    };
  }
  if (l.email_subscribes != null || l.sms_subscribes != null) {
    out.list_growth = {
      email_subscribes: l.email_subscribes ?? 'n/a', prior_week_email_subscribes: p.email_subscribes ?? 'n/a',
      email_unsubscribes: l.email_unsubscribes ?? 'n/a', prior_week_email_unsubscribes: p.email_unsubscribes ?? 'n/a',
      sms_subscribes: l.sms_subscribes ?? 'n/a', prior_week_sms_subscribes: p.sms_subscribes ?? 'n/a',
    };
  }
  return out;
}

// Spend, ROAS and email sections, plus rule-based opportunities. Everything here is computed, not modelled.
function marketingFacts(d, m) {
  const out = { opportunities: [], data_notes: [...d.notes, ...(d.insights.insight_notes || [])] };
  const { last, prior } = d.spend;
  const totalSpend = Object.values(last.platforms).reduce((n, p) => n + p.spendCents, 0);
  const priorSpend = Object.values(prior.platforms).reduce((n, p) => n + p.spendCents, 0);

  if (totalSpend || priorSpend) {
    out.paid_media = {
      total_spend: m(totalSpend),
      prior_week_total_spend: m(priorSpend),
      spend_change: change(totalSpend, priorSpend),
      mer: roasOf(d.last.cents, totalSpend),
      prior_week_mer: roasOf(d.prior.cents, priorSpend),
      platforms: Object.entries(last.platforms).filter(([, p]) => p.spendCents || p.orders).map(([name, p]) => {
        const q = prior.platforms[name] || { spendCents: 0, revenueCents: 0 };
        const row = { platform: name, spend: m(p.spendCents), prior_week_spend: m(q.spendCents), spend_change: change(p.spendCents, q.spendCents),
          impressions: p.impressions, bell_orders: p.orders, bell_revenue: m(p.revenueCents), roas: roasOf(p.revenueCents, p.spendCents),
          prior_week_roas: roasOf(q.revenueCents, q.spendCents) };
        // The platform's own count (e.g. Vibe's pixel: purchases within 7 days of an ad view). Overlaps other channels.
        if (p.platformPurchases != null) {
          Object.assign(row, { platform_reported_purchases: p.platformPurchases, platform_reported_revenue: m(p.platformRevenueCents),
            platform_reported_roas: roasOf(p.platformRevenueCents, p.spendCents) });
        }
        return row;
      }),
      top_campaigns_by_spend: [...last.campaigns].sort((a, b) => b.cents - a.cents).slice(0, 8).map((c) => ({
        platform: c.platform, name: c.campaign_name || c.campaign_id, spend: m(c.cents), bell_orders: c.orders,
        bell_revenue: m(c.revenueCents), roas: roasOf(c.revenueCents, c.cents) })),
    };
    for (const c of last.campaigns) {
      const p = last.platforms[c.platform];
      const name = c.campaign_name || c.campaign_id;
      const platformRoas = p.spendCents ? p.revenueCents / p.spendCents : 0;
      const roas = c.cents ? c.revenueCents / c.cents : 0;
      if (c.orders >= 2 && roas >= 2 && roas >= 1.5 * platformRoas) {
        out.opportunities.push(`Scale candidate: "${name}" (${c.platform}) returned ${roasOf(c.revenueCents, c.cents)} on ${m(c.cents)} spend, ${c.orders} orders`);
      } else if (c.platform !== 'vibe' && c.cents >= 5000 && c.orders === 0) {
        out.opportunities.push(`No tracked orders: "${name}" (${c.platform}) spent ${m(c.cents)} with 0 bell-attributed orders`);
      }
    }
    const gaps = last.untagged.filter((u) => last.platforms[u.platform]?.spendCents);
    if (gaps.length) {
      const n = gaps.reduce((k, u) => k + u.orders, 0);
      out.opportunities.push(`Tagging gap: ${n} paid order${n === 1 ? '' : 's'} carry campaign tags that match no campaign in the spend data (${gaps.slice(0, 4).map((u) => `${u.platform}: "${u.campaign}"`).join(', ')}), so their ROAS can't be credited`);
    }
    if (last.platforms.vibe?.spendCents) {
      out.data_notes.push('Vibe is streaming TV: viewers rarely click, so its sales mostly arrive as direct or organic visits and its tracked ROAS understates it. '
        + 'Vibe\'s own purchase count (people who bought within 7 days of seeing an ad) is shown alongside, but it overlaps with every other channel.');
    }
  } else {
    out.data_notes.push('No ad spend data for these weeks yet, so ROAS is not available.');
  }

  if (d.email?.campaigns) {
    const bell = (name) => d.emailOrders.get(String(name).toLowerCase()) || { n: 0, cents: 0 };
    out.email = {
      campaigns: d.email.campaigns.map((c) => ({
        name: c.name, recipients: c.recipients, open_rate: pct(c.recipients ? c.opens / c.recipients : 0),
        click_rate: pct(c.recipients ? c.clicks / c.recipients : 0), clicks: c.clicks,
        klaviyo_orders: c.conversions, klaviyo_revenue: m(Math.round(c.conversionValue * 100)),
        bell_orders: bell(c.name).n, bell_revenue: m(bell(c.name).cents),
      })),
      top_flows: d.email.flows.map((f) => ({
        name: f.name, recipients: f.recipients, click_rate: pct(f.recipients ? f.clicks / f.recipients : 0),
        klaviyo_orders: f.conversions, klaviyo_revenue: m(Math.round(f.conversionValue * 100)),
      })),
    };
    for (const c of out.email.campaigns) {
      if (c.bell_orders) out.opportunities.push(`Email that sold: "${c.name}" brought ${c.bell_orders} tracked order${c.bell_orders === 1 ? '' : 's'} (${c.bell_revenue})`);
      else if (c.recipients >= 500 && parseFloat(c.click_rate) < 0.5) out.opportunities.push(`Low clicks: "${c.name}" reached ${c.recipients} people and ${c.click_rate} clicked`);
    }
  }
  const f4 = d.site?.four_weeks;
  if (f4 && f4.sub_billing_failed >= 3 && f4.sub_billing_failed >= 0.2 * (f4.sub_renewed + f4.sub_billing_failed)) {
    out.opportunities.push(`Failed subscription payments: ${f4.sub_billing_failed} renewal charges failed in the last 4 weeks against ${f4.sub_renewed} that went through (check Skio's payment-retry and card-update emails)`);
  }
  if (f4 && f4.sub_new >= 5 && f4.sub_cancelled >= 0.5 * f4.sub_new) {
    out.opportunities.push(`Subscription churn: ${f4.sub_cancelled} cancellations against ${f4.sub_new} new subscriptions in the last 4 weeks (look at when in the subscription people cancel, and why)`);
  }
  out.opportunities = [...out.opportunities, ...seoFlags(d.seo || {}), ...(d.metaAds.meta_ad_flags || [])].slice(0, 10);
  return out;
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
    ...marketingFacts(d, m),
    ...trafficFacts(d.traffic),
    ...(d.seo || {}),
    ...siteFacts(d.site),
    ...withoutNotes(d.insights),
    ...d.buyers,
    ...(d.metaAds.meta_ads ? { meta_ads: d.metaAds.meta_ads, meta_ads_covered: d.metaAds.meta_ads_covered } : {}),
    weeks_in_trend: d.trend.length,
    weekly_trend: d.trend.map((t) => ({
      week_of: fmtDay(t.start), orders: t.orders, revenue: m(t.cents),
      average_order_value: t.orders ? m(Math.round(t.cents / t.orders)) : 'n/a',
      ad_spend: t.spendCents ? m(t.spendCents) : 'no spend data',
    })),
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

// The spend/ROAS, email and opportunity sections, one Slack block each (null when there's nothing to show).
const orders = (n, what = '') => `${n} ${what}order${n === 1 ? '' : 's'}`;

export function renderMarketing(f) {
  const blocks = [];
  if (f.paid_media) {
    const p = f.paid_media;
    blocks.push([
      `*Ad spend:* ${p.total_spend} (${p.spend_change} vs ${p.prior_week_total_spend}) · *MER* (all online revenue ÷ spend): ${p.mer} (vs ${p.prior_week_mer})`,
      ...p.platforms.map((x) => `• ${esc(x.platform)}: ${x.spend === '$0.00' && x.bell_orders ? 'no spend data · ' : `${x.spend} spend · `}${orders(x.bell_orders, 'tracked ')} · ${x.bell_revenue} · *ROAS ${x.roas}* (vs ${x.prior_week_roas})`
        + (x.platform_reported_purchases != null ? `\n    ${esc(x.platform)}'s own count: ${x.platform_reported_purchases} purchases · ${x.platform_reported_revenue} · ${x.platform_reported_roas}` : '')),
      '*Biggest campaigns by spend*',
      ...p.top_campaigns_by_spend.map((c) => `• ${esc(c.name)} (${esc(c.platform)}): ${c.spend} → ${orders(c.bell_orders)} · ${c.bell_revenue} · ROAS ${c.roas}`),
    ].join('\n'));
  }
  if (f.email) {
    blocks.push([
      '*Email campaigns last week*',
      ...(f.email.campaigns.length
        ? f.email.campaigns.map((c) => `• ${esc(c.name)}: ${c.recipients} sent · ${c.open_rate} opened · ${c.click_rate} clicked · ${orders(c.bell_orders, 'tracked ')} (${c.bell_revenue}) · Klaviyo credits ${c.klaviyo_orders} (${c.klaviyo_revenue})`)
        : ['• _no campaigns sent_']),
      ...(f.email.top_flows.length ? ['*Top flows*', ...f.email.top_flows.map((x) => `• ${esc(x.name)}: ${x.recipients} sent · ${x.click_rate} clicked · Klaviyo credits ${x.klaviyo_orders} (${x.klaviyo_revenue})`)] : []),
    ].join('\n'));
  }
  if (f.site_traffic) {
    const t = f.site_traffic;
    blocks.push([
      `*Site visits* (Shopify sessions): ${t.sessions} (${t.sessions_change} vs ${t.prior_week.sessions})`,
      `• Visits ${t.sessions} → added to cart ${t.added_to_cart} (${t.visit_to_cart_rate}) → checkout ${t.reached_checkout} (${t.cart_to_checkout_rate}) → bought ${t.completed_checkout} (${t.checkout_completion_rate}) · overall ${t.conversion_rate}`,
      `• Week before: ${t.prior_week.sessions} → ${t.prior_week.added_to_cart} (${t.prior_week.visit_to_cart_rate}) → ${t.prior_week.reached_checkout} (${t.prior_week.cart_to_checkout_rate}) → ${t.prior_week.completed_checkout} (${t.prior_week.checkout_completion_rate}) · overall ${t.prior_week.conversion_rate}`,
      '*Visits by source*',
      ...t.by_source.slice(0, 6).map((c) => `• ${esc(c.source)}: ${c.sessions} visits (${c.sessions_change}) · ${c.completed_checkout} bought (${c.conversion_rate})`),
    ].join('\n'));
  }
  if (f.search_google || f.ga4) {
    const g = f.search_google;
    const a = f.ga4;
    const organic = a?.channels.find((c) => c.channel === 'Organic Search');
    blocks.push([
      ...(g ? [`*Google search* (Search Console): ${g.clicks} clicks (${g.clicks_change} vs ${g.prior_week_clicks}) · ${g.impressions} impressions (${g.impressions_change}) · CTR ${g.ctr} · avg position ${g.average_position} (was ${g.prior_week_average_position})`,
        `• Brand searches ${g.branded_search_clicks} clicks (week before ${g.prior_week_branded_search_clicks}) · other searches ${g.non_branded_search_clicks} (week before ${g.prior_week_non_branded_search_clicks})`,
        ...(g.top_non_branded_queries.length ? [`• Top non-brand searches: ${g.top_non_branded_queries.slice(0, 5).map((q) => `"${esc(q.query)}" ${q.clicks} (pos ${q.position})`).join(' · ')}`] : []),
        ...(g.ranking_opportunities_last_4_weeks.length ? [`• Near page one (4 weeks): ${g.ranking_opportunities_last_4_weeks.slice(0, 4).map((q) => `"${esc(q.query)}" ${q.impressions} views, pos ${q.position}, ${q.clicks} clicks`).join(' · ')}`] : [])] : []),
      ...(a ? [`*GA4:* ${organic ? `organic search ${organic.sessions} sessions (${organic.sessions_change}), ${organic.engagement_rate} engaged · ` : ''}site engagement rate ${a.site_engagement_rate}`] : []),
    ].join('\n'));
  }
  if (f.site_funnel || f.list_growth || f.subscriptions_skio) {
    const s = f.site_funnel;
    const g = f.list_growth;
    const sub = f.subscriptions_skio;
    blocks.push([
      ...(sub ? [`*Subscriptions (Skio):* +${sub.new_subscriptions} new · −${sub.cancellations} cancelled · net ${sub.net_change >= 0 ? '+' : ''}${sub.net_change} · ${sub.renewals} renewals · ${sub.failed_payments} failed payments`,
        `• Week before: +${sub.prior_week_new_subscriptions} · −${sub.prior_week_cancellations} · ${sub.prior_week_renewals} renewals · ${sub.prior_week_failed_payments} failed  |  Last 4 weeks: +${sub.last_4_weeks.new_subscriptions} · −${sub.last_4_weeks.cancellations} · ${sub.last_4_weeks.renewals} renewals · ${sub.last_4_weeks.failed_payments} failed (${sub.last_4_weeks.failed_payment_share} of charges)`] : []),
      ...(s ? ['*Site funnel* (Klaviyo events)',
        `• Product views ${s.product_views} → add to cart ${s.add_to_carts} (${s.view_to_cart_rate}) → checkout ${s.checkouts_started} (${s.cart_to_checkout_rate}) → orders ${s.orders_placed} (${s.checkout_to_order_rate})`,
        `• Week before: ${s.prior_week_product_views} → ${s.prior_week_add_to_carts} (${s.prior_week_view_to_cart_rate}) → ${s.prior_week_checkouts_started} (${s.prior_week_cart_to_checkout_rate}) → ${s.prior_week_orders_placed} (${s.prior_week_checkout_to_order_rate})`] : []),
      ...(g ? [`*List growth:* email +${g.email_subscribes} / -${g.email_unsubscribes} (week before +${g.prior_week_email_subscribes} / -${g.prior_week_email_unsubscribes}) · SMS +${g.sms_subscribes} (week before +${g.prior_week_sms_subscribes})`] : []),
    ].join('\n'));
  }
  if (f.buyers) {
    const b = f.buyers;
    const mix = (title, rows) => (rows.length ? `*${title}:* ${rows.map((r) => `${esc(r.value)} ${r.share}`).join(' · ')}` : null);
    blocks.push([
      `*Who bought* (OuterSignal profiles for ${b.orders_with_profile} of ${b.orders_total} orders)`,
      `*New customers:* ${b.new_customer_orders} orders (${b.new_customer_share}; week before ${b.prior_week_new_customer_share}) · new ${b.new_customer_revenue} vs returning ${b.returning_customer_revenue}`,
      ...b.new_customers_by_channel.map((c) => `• ${esc(c.channel)}: ${c.new_customer_orders} of ${c.orders} new (${c.new_share})`),
      mix('Age', b.age), mix('Gender', b.gender), mix('States', b.top_states), mix('Work', b.occupations), mix('Personas', b.personas),
    ].filter(Boolean).join('\n'));
  }
  const lines = [];
  if (f.product_mix?.length) lines.push('*Products (units)*', ...f.product_mix.map((x) => `• ${esc(x.product)}: ${x.units} (${x.units_change})`));
  if (f.subscriptions) lines.push(`*Subscription-tagged orders:* ${f.subscriptions.subscription_tagged_orders} of ${f.subscriptions.orders_with_data} (${f.subscriptions.share}) · ${f.subscriptions.revenue}`);
  if (f.discounts) {
    lines.push(`*Discount codes:* used on ${f.discounts.orders_with_a_code} of ${f.discounts.orders_with_data} orders (${f.discounts.share_with_a_code})`,
      ...f.discounts.top_codes.map((c) => `• ${esc(c.code)}: ${orders(c.orders)} · ${c.order_revenue}`));
  }
  if (f.top_landing_pages?.length) lines.push('*Top landing pages*', ...f.top_landing_pages.map((x) => `• ${esc(x.page)}: ${orders(x.orders)} (${x.orders_change}) · ${x.revenue}`));
  if (f.orders_by_weekday) lines.push(`*Orders by day:* ${f.orders_by_weekday.map((x) => `${x.day} ${x.orders}`).join(' · ')}`);
  if (lines.length) blocks.push(lines.join('\n'));
  if (f.meta_ads?.length) {
    blocks.push(['*Top Meta ads by spend* (tracked = orders the bell matched to the ad; Meta = its own count)',
      ...f.meta_ads.map((a) => `• ${esc(a.ad)}: ${a.spend} (${a.spend_change}) · CTR ${a.ctr} (was ${a.prior_week_ctr}) · CPC ${a.cpc} · freq ${a.frequency} · tracked ${orders(a.tracked_orders)} ${a.tracked_revenue} · Meta ${a.meta_reported_purchases} purchases ${a.meta_reported_revenue}`),
    ].join('\n'));
  }
  if (f.opportunities.length) blocks.push(['*Worth a look*', ...f.opportunities.map((o) => `• ${esc(o)}`)].join('\n'));
  return blocks;
}

const SYSTEM_PROMPT = `You are the growth analyst for On the Brightside, a small direct-to-consumer brand selling zero-sugar, zero-calorie "feel-good" canned drinks online (12- and 24-packs, a 4-pack sampler, and subscriptions through Skio). Every Monday you get last week's numbers as JSON and write the analysis the team reads in Slack.

What the JSON can hold (a section is missing when its source isn't connected):
- totals, top source/medium, campaigns and ads (Term), each with week-over-week change
- Source "cantrip" is our sister brand Cantrip: cantrip / referral is visits from its website, cantrip / email is emails Cantrip sent that linked to us. Neither is our own marketing spend or our own email list.
- weekly_trend: the last weeks, oldest first. Use it to tell a real shift from normal week-to-week noise.
- paid_media: spend per platform and campaign. ROAS = revenue the store tracked from that platform's tagged visits ÷ its spend. MER = all online revenue ÷ all ad spend. "platform_reported_*" figures are the platform's own claims, overlap with other channels, and must never be added to store revenue.
- site_traffic: Shopify's own count of every site visit (session), the full funnel (visits → added to cart → reached checkout → completed checkout) for the week and the week before, visits and conversion rate by source (UTM source / medium, or Shopify's referrer group for untagged visits), and the campaigns that brought the most visits. This is the top of the funnel: use it to say whether a channel's problem is too few visits or visits that don't buy, and where in the funnel people drop off. Paid cost per visit = that platform's spend ÷ its visits.
- search_google (Search Console): Google search clicks, impressions, click-through rate (CTR) and average ranking position for the week and the week before; branded (searches containing brand_terms) vs other searches; top queries, biggest gains and drops; ranking_opportunities_last_4_weeks (non-brand searches where we rank 4–20 and are seen a lot but rarely clicked: the cheapest SEO wins, usually by improving or creating the page that matches the search); top pages from search. Position 1 is the top result; lower is better. Branded clicks mostly measure demand created elsewhere (ads, word of mouth); non-branded clicks are what SEO itself earns.
- ga4: Google Analytics sessions, engagement rate and average engaged time by channel group, and the top landing pages for organic search. GA4's revenue and key events are GA4's own tracking and won't match the store's orders; use them to compare channels, not as sales.
- email (Klaviyo campaigns and flows), site_funnel (Klaviyo's events; only covers visitors Klaviyo can identify, so prefer site_traffic for visit counts), list_growth
- subscriptions_skio: Skio subscription events (new, cancelled, renewals, failed payments, pauses, skips, reactivations) for the week, the week before and the last 4 weeks. Renewal orders also show up among the week's orders, usually with no visit data; weekly counts are small, so lean on the 4-week figures.
- buyers (OuterSignal): new vs returning customers overall and by channel, and the buyer mix. It covers only profiled orders.
- product_mix, discounts, subscriptions, top_landing_pages, orders_by_weekday, orders_by_time_of_day
- meta_ads: the top Meta ads by spend with click-through (CTR), cost per click (CPC), cost per thousand views (CPM), frequency (times each person saw it), orders the store tracked to the ad, and Meta's own purchase count (overlaps other channels). Use it to name the creatives to scale, refresh or stop, and to spot ads that get clicks but no orders (a landing page or offer problem rather than a creative one).
- opportunities: flags from fixed rules. data_notes: gaps and caveats in the data.
- business_brief: facts from the team that the data can't show (margins, targets, budget, priorities, sales on other channels such as Amazon). Treat it as true but possibly out of date. Use it to judge whether results are good enough, not just whether they went up or down, comparing only figures that are actually written in it or in the data.
- last_week_recommendations: what you recommended last week, if anything.

Write for a founder who isn't a data analyst: plain, direct language. Use these sections, each starting with its heading alone on a line, in Slack bold:

*What happened*
Two to four sentences: the headline for the week, and how it compares with the trend.

*Last week's advice*
Only when last_week_recommendations is present: one bullet per recommendation saying what this week's numbers show about it (followed and worked, followed with no clear effect, not visible in the data). Don't assume an action was taken unless the numbers show it.

*What's driving it*
Three to six bullets starting with "• ", each tying a movement to its most likely cause in the data (a channel, campaign or ad, email, product, offer, funnel step, or who bought). Say "likely" or "possibly": you only see these numbers, not the business.

*Recommendations*
Three to five actions in priority order, each a bullet starting with "• ". For each: what to do, the figures in the data that justify it, and how to tell next week whether it worked. Be specific: name the campaign, email, product or page. Prefer actions the team can take this week. Recommend cutting or pausing spend only where the data can judge that channel fairly, and say when a test would settle a question better than a decision now.

*Watch next week*
One or two bullets starting with "• ".

Rules:
- Use only numbers that appear in the JSON, written exactly as they appear there. Never calculate, estimate, round or invent a number, percentage, total, difference or budget amount; where the JSON has no figure for a change, describe it in words.
- Small numbers are noisy: when a figure rests on one or two orders, or the week is small, say so instead of drawing a conclusion from it.
- Respect data_notes: don't judge a channel the data can't measure fairly (for example streaming TV), and say when a section only partly covers the week.
- Plain text apart from the four bold headings: no tables, no numbered lists, no emoji, no intro or sign-off. Keep the whole note under about 400 words.`;

// Commentary text from Claude. Throws if the call fails or returns nothing usable.
export async function fetchCommentary(env, facts) {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 240_000 });
  const response = await client.beta.messages.create({
    model: DIGEST_MODEL,
    max_tokens: 16000,
    output_config: { effort: 'high' }, // a fuller analysis with recommendations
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
  const text = commentary.replace(/^\s*\d+[.)]\s/gm, ''); // list numbering isn't a figure
  const used = (text.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(norm);
  return [...new Set(used.filter((n) => !known.has(n)))];
}

const digestChannel = (env) => env.DIGEST_CHANNEL_ID || '';

// Each week's analysis, kept so the next one can follow up on its recommendations (and for /bell ask).
const HISTORY_SCHEMA = `CREATE TABLE IF NOT EXISTS digest_history (
  week_start TEXT PRIMARY KEY, posted_at TEXT, facts TEXT, commentary TEXT
)`;

async function saveAnalysis(env, weekStart, facts, commentary) {
  await env.DB.prepare(HISTORY_SCHEMA).run();
  await env.DB.prepare(`INSERT INTO digest_history (week_start, posted_at, facts, commentary) VALUES (?, ?, ?, ?)
    ON CONFLICT(week_start) DO UPDATE SET posted_at = excluded.posted_at, facts = excluded.facts, commentary = excluded.commentary`)
    .bind(weekStart, new Date().toISOString(), JSON.stringify(facts), commentary).run();
}

// The Recommendations section of the analysis for the week starting weekStart (the whole text if it has no such heading).
export async function lastAdvice(env, weekStart) {
  await env.DB.prepare(HISTORY_SCHEMA).run();
  const row = await env.DB.prepare('SELECT commentary FROM digest_history WHERE week_start = ?').bind(weekStart).first();
  if (!row?.commentary) return null;
  const m = /\*Recommendations\*\s*\n([\s\S]*?)(?=\n\s*\*[^*\n]+\*\s*\n|$)/.exec(row.commentary);
  return (m ? m[1] : row.commentary).trim() || null;
}

// Slack section blocks hold up to 3000 characters: split long text at paragraph breaks (or hard, as a last resort).
export function splitForSlack(text, max = 2900) {
  const parts = [];
  let cur = '';
  for (const para of text.split(/\n{2,}/)) {
    const next = cur ? `${cur}\n\n${para}` : para;
    if (next.length <= max) { cur = next; continue; }
    if (cur) parts.push(cur);
    cur = para;
    while (cur.length > max) { parts.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  if (cur) parts.push(cur);
  return parts;
}

// Computes, comments and posts the digest. Returns a short summary of what happened.
export async function sendWeeklyDigest(env, now = new Date()) {
  const channel = digestChannel(env);
  if (!channel) throw new Error('DIGEST_CHANNEL_ID is not set — add it in wrangler.toml');
  const digest = await computeDigest(env, now);
  const facts = digestFacts(digest);
  // What the analyst reads: the computed facts plus the team's brief and its own advice from the week before.
  const previous = await lastAdvice(env, digest.weeks.prior.start);
  const brief = await getBrief(env);
  const analystInput = { ...facts, ...(brief ? { business_brief: brief } : {}), ...(previous ? { last_week_recommendations: previous } : {}) };

  let commentary;
  let commentaryNote = null;
  try {
    commentary = await fetchCommentary(env, analystInput);
    await saveAnalysis(env, digest.weeks.last.start, analystInput, commentary);
    const bad = unverifiedNumbers(commentary, analystInput);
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
    ...renderMarketing(facts).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t.slice(0, 2990) } })),
  ];
  if (facts.data_notes.length) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: facts.data_notes.map(esc).join('  ·  ').slice(0, 2990) }] });
  if (commentary) {
    blocks.push({ type: 'divider' }, ...splitForSlack(esc(commentary)).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } })));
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
