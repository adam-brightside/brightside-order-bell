// Emails sent from Cantrip's Klaviyo that link to this store carry the same default UTM tags as our own
// emails (utm_source=Klaviyo), so they'd be counted as our email. Our Klaviyo account knows every campaign
// and flow we send; a Klaviyo-tagged visit or order whose campaign isn't one of ours is relabeled
// cantrip / email, in stored orders and site traffic.
import { klaviyo } from './klaviyo.js';

const NAMES_KEY = 'own_email_names';
const REFRESH_MS = 20 * 3600000;

// Klaviyo's utm_campaign is the campaign or flow name, sometimes with " (ID)" on the end.
export const nameKey = (s) => String(s || '').replace(/\s*\([A-Za-z0-9]{4,}\)\s*$/, '').trim().toLowerCase();

async function listNames(env, firstPath) {
  const names = [];
  let path = firstPath;
  for (let page = 0; path && page < 50; page++) {
    const j = await klaviyo(env, path);
    for (const d of j.data || []) if (d.attributes?.name) names.push(d.attributes.name);
    const next = j.links?.next;
    path = next ? next.replace('https://a.klaviyo.com/api/', '') : null;
  }
  return names;
}

// Our campaign and flow names, refreshed about daily. Returns a Set of keys, or null if Klaviyo isn't
// connected or the list has never loaded (then nothing is relabeled).
export async function ownEmailNames(env, { refresh = false } = {}) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(NAMES_KEY).first();
  const saved = row ? JSON.parse(row.value) : null;
  if (env.KLAVIYO_API_KEY && (refresh || !saved || Date.now() - Date.parse(saved.at) > REFRESH_MS)) {
    try {
      const campaigns = await listNames(env, "campaigns/?filter=equals(messages.channel,'email')&fields%5Bcampaign%5D=name");
      const flows = await listNames(env, 'flows/?fields%5Bflow%5D=name');
      if (campaigns.length + flows.length) {
        const keys = [...new Set([...campaigns, ...flows].map(nameKey))];
        await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .bind(NAMES_KEY, JSON.stringify({ at: new Date().toISOString(), keys })).run();
        return new Set(keys);
      }
    } catch (e) {
      console.warn(`Could not load our Klaviyo campaign names: ${e.message}`);
    }
  }
  return saved?.keys?.length ? new Set(saved.keys) : null;
}

const isOurs = (keys, campaign) => {
  const k = nameKey(campaign);
  return keys.has(k) || [...keys].some((own) => own.length >= 6 && k.startsWith(own));
};

// Relabels stored orders and site traffic. Returns { orders: [changed order rows], campaigns: [names], traffic: n }.
export async function relabelCantripEmail(env, opts) {
  const keys = await ownEmailNames(env, opts);
  if (!keys) return { orders: [], campaigns: [], traffic: 0, skipped: 'our Klaviyo campaign list is not available' };
  const campaigns = new Set();
  const { results: orderCampaigns } = await env.DB.prepare(
    "SELECT DISTINCT campaign FROM orders WHERE source = 'klaviyo' AND campaign IS NOT NULL AND campaign <> ''").all();
  const changed = [];
  for (const { campaign } of orderCampaigns) {
    if (isOurs(keys, campaign)) continue;
    const { results } = await env.DB.prepare("SELECT * FROM orders WHERE source = 'klaviyo' AND campaign = ?").bind(campaign).all();
    await env.DB.prepare("UPDATE orders SET source = 'cantrip', medium = 'email' WHERE source = 'klaviyo' AND campaign = ?").bind(campaign).run();
    changed.push(...results.map((r) => ({ ...r, source: 'cantrip', medium: 'email' })));
    campaigns.add(campaign);
  }
  let traffic = 0;
  const hasTraffic = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'site_traffic'").first();
  if (hasTraffic) {
    const { results: visitCampaigns } = await env.DB.prepare(
      "SELECT DISTINCT utm_campaign FROM site_traffic WHERE utm_source = 'klaviyo' AND utm_campaign <> ''").all();
    for (const { utm_campaign: campaign } of visitCampaigns) {
      if (isOurs(keys, campaign)) continue;
      // Merge into any cantrip / email row with the same day, referrer and campaign, then drop the originals.
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO site_traffic (date, referrer_source, utm_source, utm_medium, utm_campaign, sessions, cart_sessions, checkout_sessions, completed_sessions)
          SELECT date, referrer_source, 'cantrip', 'email', utm_campaign, SUM(sessions), SUM(cart_sessions), SUM(checkout_sessions), SUM(completed_sessions)
          FROM site_traffic WHERE utm_source = 'klaviyo' AND utm_campaign = ? GROUP BY date, referrer_source
          ON CONFLICT (date, referrer_source, utm_source, utm_medium, utm_campaign) DO UPDATE SET
            sessions = sessions + excluded.sessions, cart_sessions = cart_sessions + excluded.cart_sessions,
            checkout_sessions = checkout_sessions + excluded.checkout_sessions, completed_sessions = completed_sessions + excluded.completed_sessions`).bind(campaign),
        env.DB.prepare("DELETE FROM site_traffic WHERE utm_source = 'klaviyo' AND utm_campaign = ?").bind(campaign),
      ]);
      traffic++;
      campaigns.add(campaign);
    }
  }
  return { orders: changed, campaigns: [...campaigns], traffic };
}

// Names of the campaigns currently counted as Cantrip email, for /bell traffic.
export async function cantripCampaigns(env) {
  const { results } = await env.DB.prepare("SELECT DISTINCT campaign FROM orders WHERE source = 'cantrip' AND medium = 'email' AND campaign IS NOT NULL").all();
  const names = new Set(results.map((r) => r.campaign));
  const t = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'site_traffic'").first();
  if (t) {
    const { results: v } = await env.DB.prepare("SELECT DISTINCT utm_campaign FROM site_traffic WHERE utm_source = 'cantrip' AND utm_medium = 'email' AND utm_campaign <> ''").all();
    v.forEach((r) => names.add(r.utm_campaign));
  }
  return [...names];
}
