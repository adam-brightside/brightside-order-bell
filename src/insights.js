// Order-level insights for the weekly digest, all from the bell's own D1 data: product mix, discount
// codes, subscription vs one-time, landing pages, and when people buy.

import { localParts } from './dashboard.js';

// "2× Guava Glow (12 Pack)" -> { qty: 2, product: "Guava Glow (12 Pack)" }
export function parseItem(s) {
  const m = /^(\d+)×\s+(.+)$/.exec(String(s));
  return m ? { qty: Number(m[1]), product: m[2] } : { qty: 1, product: String(s) };
}

const NOT_PRODUCTS = /package protection|shipping protection|route|gift card/i;
const SUBSCRIPTION_TAG = /subscription|subscribe|autoship|skio/i;

async function weekOrders(env, w) {
  const { results } = await env.DB.prepare(
    `SELECT created_at, local_date, total_cents, items, landing_page, discount_codes, discount_cents, tags
     FROM orders WHERE local_date BETWEEN ? AND ?`,
  ).bind(w.start, w.end).all();
  return results;
}

function summarize(orders, tz) {
  const products = new Map();
  const codes = new Map();
  const pages = new Map();
  const tagCounts = new Map();
  const days = new Map();
  const dayparts = new Map();
  let recorded = 0; // orders that carry discount/tag data (stored after that feature shipped)
  let withCode = 0;
  let subscription = 0;
  let subscriptionCents = 0;
  const add = (map, key, n = 1, cents = 0) => {
    const v = map.get(key) || { n: 0, cents: 0 };
    v.n += n;
    v.cents += cents;
    map.set(key, v);
  };

  for (const o of orders) {
    for (const item of JSON.parse(o.items || '[]').map(parseItem)) {
      if (!NOT_PRODUCTS.test(item.product)) add(products, item.product, item.qty);
    }
    if (o.landing_page) add(pages, o.landing_page.replace(/^https?:\/\/[^/]+/, '') || '/', 1, o.total_cents);
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(new Date(`${o.local_date}T12:00:00Z`));
    add(days, weekday, 1, o.total_cents);
    const h = localParts(new Date(o.created_at), tz).hour;
    add(dayparts, h < 6 ? 'night (12am–6am)' : h < 12 ? 'morning (6am–12pm)' : h < 18 ? 'afternoon (12pm–6pm)' : 'evening (6pm–12am)', 1, o.total_cents);

    if (o.discount_codes == null && o.tags == null) continue;
    recorded++;
    const used = JSON.parse(o.discount_codes || '[]');
    if (used.length) withCode++;
    for (const c of used) add(codes, c, 1, o.total_cents);
    const tags = String(o.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
    for (const t of tags) add(tagCounts, t);
    if (tags.some((t) => SUBSCRIPTION_TAG.test(t))) { subscription++; subscriptionCents += o.total_cents; }
  }
  return { orders: orders.length, products, codes, pages, tagCounts, days, dayparts, recorded, withCode, subscription, subscriptionCents };
}

// Formatted facts for the digest: last week, with prior-week figures where a comparison makes sense.
export async function orderInsights(env, weeks, { money, change, pct }) {
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  const [last, prior] = (await Promise.all([weekOrders(env, weeks.last), weekOrders(env, weeks.prior)])).map((o) => summarize(o, tz));
  const top = (map, n, sortBy = 'n') => [...map.entries()].sort((a, b) => b[1][sortBy] - a[1][sortBy] || b[1].n - a[1].n).slice(0, n);

  const out = {
    product_mix: top(last.products, 8).map(([product, v]) => ({
      product, units: v.n, prior_week_units: prior.products.get(product)?.n || 0, units_change: change(v.n, prior.products.get(product)?.n || 0),
    })),
    top_landing_pages: top(last.pages, 5).map(([page, v]) => ({
      page, orders: v.n, revenue: money(v.cents), prior_week_orders: prior.pages.get(page)?.n || 0,
      orders_change: change(v.n, prior.pages.get(page)?.n || 0),
    })),
    orders_by_weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => ({ day: d, orders: last.days.get(d)?.n || 0 })),
    orders_by_time_of_day: top(last.dayparts, 4).map(([part, v]) => ({ time_of_day: part, orders: v.n, revenue: money(v.cents) })),
  };

  // Discount and subscription data only exists for orders stored after it started being recorded.
  if (last.recorded) {
    out.discounts = {
      orders_with_data: last.recorded,
      orders_with_a_code: last.withCode,
      share_with_a_code: pct(last.withCode / last.recorded),
      top_codes: top(last.codes, 6).map(([code, v]) => ({ code, orders: v.n, order_revenue: money(v.cents) })),
    };
    out.subscriptions = {
      orders_with_data: last.recorded,
      subscription_tagged_orders: last.subscription,
      share: pct(last.subscription / last.recorded),
      revenue: money(last.subscriptionCents),
      top_order_tags: top(last.tagCounts, 8).map(([tag, v]) => ({ tag, orders: v.n })),
    };
    if (last.recorded < last.orders) {
      out.insight_notes = [`Discount codes and order tags are recorded for ${last.recorded} of last week's ${last.orders} orders (recording started recently).`];
    }
  } else {
    out.insight_notes = ['Discount codes and order tags start being recorded with this update, so those sections appear from next week.'];
  }
  return out;
}
