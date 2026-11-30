// Anomaly alerts (no AI): a quiet spell with no orders during waking hours, and a run of orders
// with weak attribution. Each posts once, then stays quiet until the situation resets.

import { slackApi, esc, prettyDate } from './slack.js';
import { localYmd, zonedTime } from './dashboard.js';

const ACTIVE_FROM = 7; // 7am
const ACTIVE_TO = 23; // 11pm

// Alerts stay off until a channel is set, so testing never spills into the main orders channel.
const alertChannel = (env) => env.ALERT_CHANNEL_ID || env.DIGEST_CHANNEL_ID || '';

async function getMeta(env, key) {
  const r = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}
async function setMeta(env, key, value) {
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value).run();
}

const addDays = (ymd, n) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

// Milliseconds between two instants that fall within 7am–11pm in the store's time zone.
// Overnight hours don't count, so a quiet night alone never trips the alert.
export function activeMsBetween(fromMs, toMs, tz) {
  let total = 0;
  let day = localYmd(new Date(fromMs), tz);
  const lastDay = localYmd(new Date(toMs), tz);
  for (let i = 0; i < 60 && day <= lastDay; i++, day = addDays(day, 1)) {
    const start = Math.max(fromMs, zonedTime(day, ACTIVE_FROM, tz));
    const end = Math.min(toMs, zonedTime(day, ACTIVE_TO, tz));
    if (end > start) total += end - start;
  }
  return total;
}

const isActiveHour = (now, tz) => {
  const day = localYmd(now, tz);
  return now >= zonedTime(day, ACTIVE_FROM, tz) && now < zonedTime(day, ACTIVE_TO, tz);
};

// No orders for more than NO_ORDER_ALERT_HOURS of waking time. One warning per quiet spell.
export async function checkNoOrders(env, now = new Date()) {
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  if (!alertChannel(env) || !isActiveHour(now, tz)) return null;
  const last = await env.DB.prepare('SELECT name, created_at FROM orders ORDER BY created_at DESC LIMIT 1').first();
  if (!last) return null;
  const limitHours = Number(env.NO_ORDER_ALERT_HOURS) || 12;
  const quietMs = activeMsBetween(Date.parse(last.created_at), now.getTime(), tz);
  if (quietMs <= limitHours * 3600000) return null;
  if ((await getMeta(env, 'no_orders_alerted_after')) === last.created_at) return null; // already warned about this spell

  await slackApi('chat.postMessage', {
    channel: alertChannel(env),
    text: `:rotating_light: No online orders for over ${limitHours} hours (between 7am and 11pm). `
      + `The last one was ${esc(last.name)}, ${prettyDate(last.created_at, tz)}. `
      + 'Worth checking the store and checkout are working. This alert won\'t repeat until a new order comes in.',
  }, env);
  await setMeta(env, 'no_orders_alerted_after', last.created_at);
  return last.name;
}

// "Weak" attribution: the bell couldn't say where the order came from.
const isWeak = (o) => o.source === '(direct)' || o.attribution_method === 'landing_site';

// More than 60% of the last 10 orders weak. At most one warning per day.
export async function checkAttribution(env, now = new Date()) {
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  if (!alertChannel(env)) return null;
  const { results } = await env.DB.prepare(
    'SELECT name, source, attribution_method FROM orders WHERE posted = 1 ORDER BY created_at DESC LIMIT 10',
  ).all();
  if (results.length < 10) return null;
  const direct = results.filter((o) => o.source === '(direct)');
  const notReady = results.filter((o) => o.source !== '(direct)' && o.attribution_method === 'landing_site');
  const weak = results.filter(isWeak).length;
  if (weak / results.length <= 0.6) return null;
  const today = localYmd(now, tz);
  if ((await getMeta(env, 'attribution_alerted_on')) === today) return null;

  const parts = [];
  if (direct.length) parts.push(`${direct.length} show "(direct)" (${direct.map((o) => esc(o.name)).join(', ')})`);
  if (notReady.length) parts.push(`${notReady.length} posted before Shopify's visit data was ready (${notReady.map((o) => esc(o.name)).join(', ')})`);
  await slackApi('chat.postMessage', {
    channel: alertChannel(env),
    text: `:warning: ${weak} of the last 10 orders have weak attribution: ${parts.join('; ')}. `
      + 'Check that ad and email links still carry UTM tags, and that /admin/shopify-check works. One alert per day at most.',
  }, env);
  await setMeta(env, 'attribution_alerted_on', today);
  return weak;
}
