// Brightside Order Bell — Cloudflare Worker
// Shopify orders/create webhook → Slack bell message + running tally tab

import { trafficCheck, syncTraffic, startTrafficBackfill, runTrafficBackfill } from './traffic.js';
import { relabelCantripEmail } from './cantrip.js';
import { seoCheck, startSeoBackfill, runSeoBackfill, seoConnected } from './seo.js';
import { resolveAttribution } from './utm.js';
import { postOrderMessage, updateOrderMessage, slackApi, prettyDate } from './slack.js';
import { parseLandingUrl, normalizeChannel } from './utm.js';
import { refreshDashboard, localYmd } from './dashboard.js';
import { sendToSheet, syncSheet } from './sheets.js';
import { sendWeeklyDigest, maybeSendWeeklyDigest } from './digest.js';
import { checkNoOrders, checkAttribution } from './alerts.js';
import { handleSpendIngest, syncMetaSpend, spendWeek } from './spend.js';
import { emailWeek } from './klaviyo.js';
import { syncVibeSpend, vibeConnected } from './vibe.js';
import { handleOuterSignalWebhook, profilesCheck } from './outersignal.js';
import { handleSlashCommand, runSlashQueue } from './slash.js';
import { handleBrief } from './brief.js';
import { answerQuestion } from './ask.js';
import { handleSlackEvent, runChatQueue } from './chat.js';
import { localParts, localYmd as ymdIn } from './dashboard.js';
import { hasShopifyCreds, getShopifyToken, fetchJourney, fetchRecentOrders, graphqlEndpoint, fallbackMethodLabel } from './shopify.js';

const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/webhooks/shopify/orders-create') {
      return handleShopifyWebhook(request, env, ctx);
    }
    // Ad spend pushed by the Google Ads script (or any other platform), header x-ingest-key: <INGEST_KEY>
    if (request.method === 'POST' && url.pathname === '/ingest/spend') {
      return handleSpendIngest(request, env);
    }
    // /bell slash command from Slack: runs an admin route on the caller's behalf, as if with the admin key
    // Chat: Slack Events API (@mentions, DMs, replies in the bell's threads)
    if (request.method === 'POST' && url.pathname === '/slack/events') {
      return handleSlackEvent(request, env, ctx);
    }
    if (request.method === 'POST' && url.pathname === '/slack/command') {
      return handleSlashCommand(request, env, ctx, runAdminAs(env, ctx));
    }
    // Per-order customer profiles from an OuterSignal Playbook webhook (signed with OUTERSIGNAL_WEBHOOK_SECRET)
    if ((request.method === 'POST' || request.method === 'PUT') && url.pathname === '/ingest/outersignal') {
      return handleOuterSignalWebhook(request, env);
    }

    // Admin helpers (require header x-admin-key: <ADMIN_KEY>)
    if (url.pathname.startsWith('/admin/')) {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) {
        return new Response('Unauthorized', { status: 401 });
      }
      try {
        if (url.pathname === '/admin/test') {
          await processOrder(sampleOrder(env), env, { isTest: true });
          return new Response('Test order posted to Slack (not counted in totals).');
        }
        if (url.pathname === '/admin/refresh') {
          await refreshDashboard(env);
          return new Response('Dashboard refreshed.');
        }
        if (url.pathname === '/admin/shopify-check') {
          // Read-only: gets a token and reads the shop name + latest order's journey. Changes nothing in Shopify.
          let token;
          try {
            token = await getShopifyToken(env, true);
          } catch (e) {
            return new Response(`Shopify check FAILED getting a token for ${env.SHOPIFY_STORE}: ${e.message}`);
          }
          if (!token) return new Response('No Shopify credentials set (SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET).');
          const r = await fetch(graphqlEndpoint(env), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
            body: JSON.stringify({ query: `{ shop { name } orders(first: 5, reverse: true) { nodes { id name createdAt } } }` }),
          });
          const text = await r.text();
          const lines = [`Shopify check (${r.status}): ${text.slice(0, 500)}`, '', 'Journey lookup, same code path as a real order:'];
          let orders = [];
          try { orders = JSON.parse(text).data.orders.nodes; } catch { /* shown above */ }
          for (const o of orders) {
            const mins = Math.round((Date.now() - Date.parse(o.createdAt)) / 60000);
            const j = await fetchJourney({ name: o.name, admin_graphql_api_id: o.id }, env, 1);
            const result = j.error
              ? `ERROR (${j.error.transient ? 'temporary' : 'setup'}): ${j.error.message}`
              : j.ready ? `ready: ${j.visit ? j.visit.landingPage : 'no visits recorded'}` : 'not ready yet';
            lines.push(`  ${o.name} (placed ${mins} min ago): ${result}`);
          }
          return new Response(lines.join('\n'));
        }
        if (url.pathname === '/admin/recheck') {
          // Optional query params: ?days=60 (how far back), ?all=1 (also re-check already-fixed orders)
          const days = Number(url.searchParams.get('days')) || 60;
          const all = url.searchParams.get('all') === '1';
          await ensureSchema(env);
          const r = await recheckOrders(env, { days, all });
          const lines = [
            `Re-checked ${r.checked} orders from the last ${days} days. ${r.updated} updated from Shopify's customer journey.`,
            r.changes.length ? `Attribution changed:\n  ${r.changes.join('\n  ')}` : 'No attribution changes.',
            `Google Sheet: ${r.sheet}`,
            r.error ? `Shopify lookup FAILED: ${r.error.message}` : '',
            r.notReady ? `${r.notReady} orders had no journey data ready yet (they'll be retried).` : '',
            r.error && !r.error.transient
              ? `Stopped early. Fix the Shopify error above, then run this command again (${r.remaining} orders still to check).`
              : r.remaining ? `${r.remaining} orders still to check — run this command again.` : 'All done.',
          ].filter(Boolean);
          return new Response(lines.join('\n'));
        }
        if (url.pathname === '/admin/fix-slack') {
          // Run /admin/recheck first so the stored data is correct, then this edits the posts to match.
          // ?all=1 re-edits every post; it pages with ?offset=N since already-edited posts look the same.
          const days = Number(url.searchParams.get('days')) || 60;
          const all = url.searchParams.get('all') === '1';
          const offset = Number(url.searchParams.get('offset')) || 0;
          const r = await fixSlackPosts(env, { days, all, offset });
          const lines = [
            `Found ${r.scanned} order posts in the last ${days} days. Edited ${r.fixed.length}:`,
            ...r.fixed.map((f) => '  ' + f),
            r.notFound.length ? `Not in the database (posted before tracking started): ${r.notFound.join(', ')}` : '',
            !r.remaining ? 'All done.'
              : all ? `${r.remaining} more to edit — run this command again with &offset=${offset + r.fixed.length}`
                : `${r.remaining} more to edit — run this command again.`,
          ].filter(Boolean);
          return new Response(lines.join('\n'));
        }
        if (url.pathname === '/admin/traffic-check') {
          // Read-only: Shopify scopes and a few ShopifyQL traffic queries, to confirm what the store returns.
          return new Response(await trafficCheck(env));
        }
        if (url.pathname === '/admin/traffic-sync') {
          // Backfills Shopify sessions per day and source (?days=60, at most 120). Read-only in Shopify.
          const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 120);
          // Records the range; the per-minute cron loads a few days at a time (days already saved are skipped).
          await startTrafficBackfill(env, daysAgo(env, days), daysAgo(env, 1));
          return new Response(`Started loading ${days} days of Shopify site traffic in the background, about 5 days a minute (so roughly ${Math.ceil(days / 5)} minutes). \`/bell traffic\` shows progress.`);
        }
        if (url.pathname === '/admin/orders-check') {
          // Read-only: lists Shopify's recent orders and what the bell did with each (?hours=48).
          const hours = Number(url.searchParams.get('hours')) || 48;
          return new Response(await ordersCheck(env, hours));
        }
        if (url.pathname === '/admin/seo-check') {
          // Read-only: Google connection, what Search Console and GA4 return, and what's stored.
          return new Response(await seoCheck(env));
        }
        if (url.pathname === '/admin/seo-sync') {
          // Starts a background load of Search Console and GA4 history (?days=90, at most 480).
          if (!seoConnected(env)) return new Response('Google not connected yet: see /bell seo.');
          const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 90, 1), 480);
          await startSeoBackfill(env, daysAgo(env, days), daysAgo(env, 1));
          return new Response(`Started loading ${days} days of Google search and GA4 data in the background, about 4 days a minute (roughly ${Math.ceil(days / 4)} minutes). \`/bell seo\` shows progress.`);
        }
        if (url.pathname === '/admin/cantrip-email') {
          // Re-reads our Klaviyo campaign list and files Klaviyo-tagged orders and visits whose campaign isn't ours
          // as cantrip / email. Safe to re-run.
          const r = await applyCantripRelabel(env, { refresh: true });
          return new Response(r.skipped ? `Skipped: ${r.skipped}.` : [
            `Moved to cantrip / email: ${r.orders} orders and ${r.traffic} campaigns' site visits.`,
            r.campaigns.length ? `Campaigns that aren't in our Klaviyo: ${r.campaigns.join(', ')}` : 'No Klaviyo-tagged campaigns outside our account found.',
            `Google Sheet: ${r.sheet}`,
          ].join('\n'));
        }
        if (url.pathname === '/admin/normalize') {
          // One-time: applies the source/medium grouping to orders stored before it existed. Safe to re-run.
          const r = await normalizeStoredOrders(env);
          return new Response(`Regrouped ${r.orders} orders:${r.changes.map((c) => `\n  ${c}`).join('')}\nGoogle Sheet: ${r.sheet}`);
        }
        if (url.pathname === '/admin/digest-now') {
          // Posts last week's digest to DIGEST_CHANNEL_ID right away (for testing; doesn't affect Monday's).
          const r = await sendWeeklyDigest(env, new Date());
          return new Response([
            `Digest posted for ${r.week}: ${r.orders} orders, ${r.revenue}.`,
            r.commentary ? 'AI commentary: included.' : 'AI commentary: FAILED (numbers were posted anyway).',
            r.note ? `Note: ${r.note}` : '',
          ].filter(Boolean).join('\n'));
        }
        if (url.pathname === '/admin/ask') {
          // JSON body { question }. The answer is Slack-formatted text (see x-bell-format).
          const { question = '' } = await request.json().catch(() => ({}));
          if (!String(question).trim()) return new Response('Ask a question in the body: { "question": "..." }', { status: 400 });
          return new Response(await answerQuestion(env, String(question).trim()), { headers: { 'x-bell-format': 'mrkdwn' } });
        }
        if (url.pathname === '/admin/brief') {
          // Shows or edits the business brief the analyst reads (JSON body { action, text }; none = show).
          return await handleBrief(request, env);
        }
        if (url.pathname === '/admin/profiles-check') {
          // Read-only: whether OuterSignal profiles are arriving and matching orders.
          return new Response(await profilesCheck(env));
        }
        if (url.pathname === '/admin/spend-check') {
          // Refreshes Meta spend and shows what spend and email data the digest will see for the last 14 days.
          return new Response(await spendCheck(env));
        }
        if (url.pathname === '/admin/sync-sheet') {
          // Copies every stored real order to the Google Sheet (skips ones already there)
          const r = await syncSheet(env, null);
          return new Response(`Sheet sync OK: ${JSON.stringify(r)}`);
        }
      } catch (e) {
        return new Response('ERROR: ' + (e.stack || e.message), { status: 500 });
      }
    }

    return new Response('Order Bell is running.', { status: url.pathname === '/' ? 200 : 404 });
  },

  // Hourly (see [triggers] in wrangler.toml): rolls WTD/MTD over on the canvas even with no new
  // orders, and re-sends recent orders to the sheet so any missed row fills itself in.
  async scheduled(event, env, ctx) {
    if (event.cron !== '0 * * * *') {
      await processPending(env); // every minute: ring the bell for held orders
      await runSlashQueue(env, runAdminAs(env, ctx)).catch((e) => console.error('slash queue failed', e.message));
      await runChatQueue(env, runAdminAs(env, ctx)).catch((e) => console.error('chat queue failed', e.message));
      await runTrafficBackfill(env).catch((e) => console.error('traffic backfill failed', e.message));
      await runSeoBackfill(env).catch((e) => console.error('SEO backfill failed', e.message));
      if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 0) {
        if (hasShopifyCreds(env)) await catchUpMissedOrders(env, 2).catch((e) => console.error('Catch-up failed:', e.message));
        const now = new Date(event.scheduledTime);
        await checkNoOrders(env, now).catch((e) => console.error('No-orders alert failed:', e.message));
        await checkAttribution(env, now).catch((e) => console.error('Attribution alert failed:', e.message));
      }
      // ...then look again for orders that posted before Shopify's journey was ready (it can take an hour+).
      if (!hasShopifyCreds(env)) return;
      const r = await recheckOrders(env, { days: FOLLOWUP_HOURS / 24, limit: 5 });
      if (r.changes.length) console.log('Follow-up:', r.changes.join('; '));
      if (r.error) console.error('Follow-up: Shopify lookup failed:', r.error.message);
      return;
    }
    // Hourly: re-check the last 3 days, roll the canvas over, fill any missing sheet rows.
    await ensureSchema(env);
    const jobs = [
      recheckOrders(env, { days: 3, limit: 10 }).then((r) => {
        if (r.changes.length) console.log('Recheck:', r.changes.join('; '));
        if (r.error) console.error('Recheck: Shopify lookup failed:', r.error.message);
      }),
      refreshDashboard(env),
      syncSheet(env, 35),
    ];
    if (hasShopifyCreds(env)) jobs.push(catchUpMissedOrders(env, 48)); // a longer look back once an hour
    jobs.push(applyCantripRelabel(env)); // Cantrip's emails to our store: cantrip / email, not our email
    jobs.push(maybeSendWeeklyDigest(env, new Date(event.scheduledTime))); // Mondays 8am store time
    if (localParts(new Date(event.scheduledTime), env.STORE_TIMEZONE || 'America/New_York').hour === 6) {
      jobs.push(syncMetaSpend(env, daysAgo(env, 7), daysAgo(env, 0))); // daily refresh: Meta revises recent days
      jobs.push(syncTraffic(env, daysAgo(env, 3), daysAgo(env, 1)).then((r) => r.error && console.warn(`Traffic sync: ${r.error}`))
        .catch((e) => console.warn(`Traffic sync failed: ${e.message}`))); // Shopify sessions for the last few days
      // Google's last few days get revised: queue them for the per-minute loader (unless a bigger load is running)
      if (seoConnected(env)) {
        jobs.push(env.DB.prepare("SELECT 1 FROM meta WHERE key = 'seo_backfill'").first()
          .then((running) => running || startSeoBackfill(env, daysAgo(env, 6), daysAgo(env, 1))));
      }
      if (vibeConnected(env)) jobs.push(syncVibeSpend(env, daysAgo(env, 14), daysAgo(env, 1))); // Vibe reports take minutes
    }
    const results = await Promise.allSettled(jobs);
    results.forEach((r) => r.status === 'rejected' && console.error('scheduled job failed', r.reason?.stack || r.reason));
  },
};
export default worker;

async function handleShopifyWebhook(request, env, ctx) {
  const raw = await request.arrayBuffer();
  const ok = await verifyShopifyHmac(raw, request.headers.get('x-shopify-hmac-sha256'), env.SHOPIFY_WEBHOOK_SECRET);
  if (!ok) return new Response('Invalid signature', { status: 401 });

  const order = JSON.parse(new TextDecoder().decode(raw));
  // Shopify wants a fast 200 (<5s); do the Slack work in the background.
  ctx.waitUntil(processOrder(order, env).catch((e) => console.error('processOrder failed', order?.id, e.stack || e)));
  return new Response('ok');
}

async function verifyShopifyHmac(rawBody, header, secret) {
  if (!header || !secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, rawBody));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  const expected = btoa(bin);
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

// Only online-store orders count (skip POS, draft orders, subscription renewals, wholesale apps, etc.)
const onlineSources = (env) => (env.ONLINE_SOURCE_NAMES || 'web').split(',').map((s) => s.trim());

async function processOrder(order, env, { isTest = false } = {}) {
  if (!isTest && !onlineSources(env).includes(order.source_name)) {
    console.log(`Skipping order ${order.name}: source_name=${order.source_name}`);
    return;
  }
  const isShopifyTest = order.test === true; // bogus-gateway test checkouts
  console.log(`Order ${order.name}: source_name=${order.source_name} total=${order.total_price} landing_site=${order.landing_site} referring_site=${order.referring_site}`);
  if (!isTest && env.SKIP_ZERO_DOLLAR_ORDERS === 'true' && !(parseFloat(order.total_price || '0') > 0)) {
    console.log(`Skipping $0 order ${order.name}`);
    return;
  }

  const attr = resolveAttribution({
    landingSite: order.landing_site,
    referringSite: order.referring_site,
    storefrontDomain: env.STOREFRONT_DOMAIN,
  });
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  const createdAt = new Date(order.created_at || Date.now()).toISOString();
  const rec = {
    id: String(order.id),
    name: order.name || `#${order.order_number}`,
    created_at: createdAt,
    local_date: localYmd(new Date(createdAt), tz),
    total_cents: Math.round(parseFloat(order.total_price || '0') * 100),
    currency: order.currency || env.CURRENCY || 'USD',
    items: (order.line_items || []).map(
      (li) => `${li.quantity}× ${li.title}${li.variant_title ? ` (${li.variant_title})` : ''}`,
    ),
    // For the digest: discount codes used, total discount, and tags (e.g. Skio's subscription tags).
    // The webhook carries them; orders rung by the catch-up job (from GraphQL) don't, and store null.
    discount_codes: Array.isArray(order.discount_codes)
      ? JSON.stringify(order.discount_codes.map((d) => String(d.code || '').toUpperCase()).filter(Boolean)) : null,
    discount_cents: order.total_discounts != null ? Math.round(parseFloat(order.total_discounts) * 100) : null,
    tags: typeof order.tags === 'string' ? order.tags : null,
  };

  // Admin test + Shopify bogus-gateway orders: post right away, never stored or counted.
  if (isTest || isShopifyTest) {
    await postOrderMessage(rec, attr, env, { isTest: true });
    await refreshDashboard(env);
    return;
  }

  await ensureSchema(env);
  // Stored as pending (posted = 0). INSERT OR IGNORE = idempotent against Shopify webhook retries.
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO orders
      (id, name, created_at, local_date, total_cents, currency, items,
       landing_page, full_url, source, medium, campaign, content, term, referrer, attribution_method, posted,
       discount_codes, discount_cents, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).bind(
    rec.id, rec.name, rec.created_at, rec.local_date, rec.total_cents, rec.currency, JSON.stringify(rec.items),
    attr.landingPage, attr.fullUrl, attr.source, attr.medium, attr.campaign, attr.content, attr.term,
    attr.referrer, attr.method, rec.discount_codes, rec.discount_cents, rec.tags,
  ).run();
  if (res.meta.changes === 0) return; // already received

  const row = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(rec.id).first();
  if (!hasShopifyCreds(env)) return finalizeOrder(env, row, { ready: false, visit: null });

  // Quick first look; if Shopify's journey isn't ready yet, the per-minute job keeps checking.
  const journey = await fetchJourney({ name: rec.name, admin_graphql_api_id: order.admin_graphql_api_id }, env, 1);
  if (journey.ready) return finalizeOrder(env, row, journey);
  // A setup problem (bad credentials, missing scope) won't fix itself: post now and say why.
  if (journey.error && !journey.error.transient) return finalizeOrder(env, row, journey);
  console.log(`${rec.name}: journey not ready yet — holding the bell`);
}

// Runs an admin route internally, as if called with the admin key (for /bell).
const runAdminAs = (env, ctx) => (path, body = null) => worker.fetch(new Request(`https://bell${path}`, {
  method: 'POST', body, headers: { 'x-admin-key': env.ADMIN_KEY || '', ...(body ? { 'Content-Type': 'application/json' } : {}) },
}), env, ctx);

const daysAgo = (env, n) => ymdIn(new Date(Date.now() - n * 86400000), env.STORE_TIMEZONE || 'America/New_York');

// Plain-text report for /admin/spend-check.
async function spendCheck(env) {
  const lines = [];
  const since = daysAgo(env, 13);
  const until = daysAgo(env, 0);
  const meta = await syncMetaSpend(env, since, until).catch((e) => ({ error: e.message }));
  lines.push(`Meta: ${meta.error ? `FAILED: ${meta.error}` : meta.skipped || `connected, refreshed ${meta.saved} campaign-days`}`);
  // A web request shouldn't hang for minutes: wait about a minute here; the 6am job waits longer.
  const vibe = await syncVibeSpend(env, since, until, { maxPolls: 6 }).catch((e) => ({ error: e.message }));
  lines.push(`Vibe: ${vibe.error ? `FAILED: ${vibe.error}` : vibe.skipped || `connected, refreshed ${vibe.saved} campaign-days`}`);
  const w = await spendWeek(env, { start: since, end: until });
  const platforms = Object.entries(w.platforms);
  lines.push(`Spend stored for ${since} to ${until}:`);
  if (!platforms.length) lines.push('  none yet');
  for (const [name, p] of platforms) {
    lines.push(`  ${name}: ${p.spendCents ? `$${(p.spendCents / 100).toFixed(2)} spend` : 'no spend data yet'}, ${p.orders} tracked orders, $${(p.revenueCents / 100).toFixed(2)} revenue`
      + (p.platformPurchases != null ? `; ${name} itself reports ${p.platformPurchases} purchases, $${(p.platformRevenueCents / 100).toFixed(2)}` : ''));
  }
  // Gaps only mean something once that platform's spend is in: until then every campaign is unmatched.
  for (const u of w.untagged.filter((x) => w.platforms[x.platform]?.spendCents).slice(0, 10)) {
    lines.push(`  tagging gap: ${u.platform} orders tagged "${u.campaign}" match no campaign in the spend data`);
  }
  const email = await emailWeek(env, new Date(Date.now() - 7 * 86400000).toISOString(), new Date().toISOString())
    .catch((e) => ({ error: e.message }));
  lines.push(`Klaviyo: ${email.error ? `FAILED: ${email.error}` : email.skipped || `connected, ${email.campaigns.length} campaigns and ${email.flows.length} flows sent in the last 7 days`}`);
  lines.push(`Google Ads: pushed to /ingest/spend (${env.INGEST_KEY ? 'INGEST_KEY is set' : 'INGEST_KEY is NOT set yet'}).`);
  return lines.join('\n');
}

// Safety net for missed webhooks: asks Shopify for recent orders and rings the bell for any online
// order the webhook never delivered. Returns the names of the orders it caught up.
async function catchUpMissedOrders(env, hours) {
  await ensureSchema(env);
  const orders = await fetchRecentOrders(env, hours);
  const known = await knownOrderIds(env, hours);
  const missed = orders
    .filter((o) => !known.has(String(o.id)) && !o.test && onlineSources(env).includes(o.source_name))
    .reverse() // oldest first
    .slice(0, 10); // stay under the per-run request limit; the next run picks up the rest
  for (const o of missed) {
    console.warn(`Catch-up: ${o.name} never arrived by webhook, ringing it now`);
    await processOrder(o, env);
  }
  return missed.map((o) => o.name);
}

async function knownOrderIds(env, hours) {
  const since = new Date(Date.now() - (hours + 1) * 3600000).toISOString();
  const { results } = await env.DB.prepare('SELECT id FROM orders WHERE created_at >= ?').bind(since).all();
  return new Set(results.map((r) => r.id));
}

// Plain-text report for /admin/orders-check.
async function ordersCheck(env, hours) {
  await ensureSchema(env);
  const tz = env.STORE_TIMEZONE || 'America/New_York';
  const orders = await fetchRecentOrders(env, hours);
  const since = new Date(Date.now() - (hours + 1) * 3600000).toISOString();
  const { results } = await env.DB.prepare(
    'SELECT id, posted, slack_ts, source, medium, attribution_method FROM orders WHERE created_at >= ?',
  ).bind(since).all();
  const rows = new Map(results.map((r) => [r.id, r]));
  const online = onlineSources(env);
  const counts = {};
  const lines = orders.map((o) => {
    const row = rows.get(String(o.id));
    let status;
    if (o.test) status = 'Shopify test order (posted as [TEST], not counted)';
    else if (!online.includes(o.source_name)) status = `skipped: not an online-store order (ONLINE_SOURCE_NAMES = ${online.join(', ')})`;
    else if (!row) status = 'MISSED: the webhook never arrived (the catch-up job rings it within 5 minutes)';
    else if (!row.posted) status = 'held: waiting for Shopify visit data';
    else status = `rang${row.slack_ts ? '' : ' (no Slack post linked)'} · ${row.source} / ${row.medium} · ${row.attribution_method}`;
    const key = online.includes(o.source_name) ? o.source_name : `${o.source_name} (skipped)`;
    counts[key] = (counts[key] || 0) + 1;
    return `${o.name}  ${prettyDate(o.created_at, tz)}  $${o.total_price}  source_name=${o.source_name}\n    -> ${status}`;
  });
  const bySource = Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  return [`${orders.length} Shopify orders in the last ${hours} hours. By source_name: ${bySource}`, '', ...lines].join('\n');
}

// Rewrites stored source/medium to the normalizeChannel grouping, one UPDATE per distinct pair
// (a handful of queries however many orders), then re-sends the changed rows to the sheet.
// Runs relabelCantripEmail and updates the sheet and canvas for any orders it moved.
async function applyCantripRelabel(env, opts) {
  const r = await relabelCantripEmail(env, opts);
  let sheet = 'nothing to update';
  if (r.orders.length) {
    try {
      const s = await sendToSheet(r.orders, env, { update: true });
      sheet = s.skipped || `updated ${s.updated ?? 0} rows`;
    } catch (e) {
      sheet = `FAILED: ${e.message}`;
    }
    await refreshDashboard(env);
  }
  return { ...r, orders: r.orders.length, sheet };
}

async function normalizeStoredOrders(env) {
  const { results: pairs } = await env.DB.prepare('SELECT source, medium, COUNT(*) AS n FROM orders GROUP BY source, medium').all();
  const changes = [];
  const changedRows = [];
  for (const p of pairs) {
    const [source, medium] = normalizeChannel(p.source, p.medium);
    if (source === p.source && medium === p.medium) continue;
    const { results } = await env.DB.prepare('SELECT * FROM orders WHERE source = ? AND medium = ?').bind(p.source, p.medium).all();
    if (!results.length) continue; // e.g. a NULL source, which = can't match
    await env.DB.prepare('UPDATE orders SET source = ?, medium = ? WHERE source = ? AND medium = ?')
      .bind(source, medium, p.source, p.medium).run();
    changes.push(`${p.source} / ${p.medium} → ${source} / ${medium} (${results.length})`);
    changedRows.push(...results.map((r) => ({ ...r, source, medium })));
  }
  const orders = changedRows.length;
  let sheet = 'nothing to update';
  if (orders) {
    const rows = changedRows;
    try {
      const r = await sendToSheet(rows, env, { update: true });
      sheet = r.skipped || `updated ${r.updated ?? 0} rows`;
    } catch (e) {
      sheet = `FAILED: ${e.message}`;
    }
    await refreshDashboard(env);
  }
  return { orders, changes, sheet };
}

// Attribution that recheck treats as settled. journey_unavailable = Shopify never built the journey.
const FINAL_METHODS = ['customer_journey', 'journey_no_visits', 'journey_unavailable'];
const GIVE_UP_DAYS = 2; // inside the hourly job's 3-day window, so it settles these on its own

// How long after posting the per-minute job keeps looking for Shopify's journey (the hourly job covers 3 days).
const FOLLOWUP_HOURS = 3;

let schemaChecked = false;
async function ensureSchema(env) {
  if (schemaChecked) return;
  const { results } = await env.DB.prepare('PRAGMA table_info(orders)').all();
  if (!results.some((c) => c.name === 'posted')) {
    // Existing rows were already posted before this feature existed.
    await env.DB.prepare('ALTER TABLE orders ADD COLUMN posted INTEGER NOT NULL DEFAULT 1').run();
  }
  if (!results.some((c) => c.name === 'slack_ts')) {
    await env.DB.prepare('ALTER TABLE orders ADD COLUMN slack_ts TEXT').run(); // Slack message id, for edits
  }
  for (const [col, type] of [['discount_codes', 'TEXT'], ['discount_cents', 'INTEGER'], ['tags', 'TEXT']]) {
    if (!results.some((c) => c.name === col)) await env.DB.prepare(`ALTER TABLE orders ADD COLUMN ${col} ${type}`).run();
  }
  schemaChecked = true;
}

// Final attribution → Slack bell → canvas → sheet. Runs once per order.
async function finalizeOrder(env, row, journey, { timedOut = false } = {}) {
  const attr = resolveAttribution({
    landingSite: row.full_url,
    referringSite: row.referrer,
    journeyVisit: journey.visit,
    storefrontDomain: env.STOREFRONT_DOMAIN,
  });
  const storedMethod = journey.visit ? attr.method : journey.ready ? 'journey_no_visits' : 'landing_site';

  // Claim the order atomically so the webhook and the per-minute job can't both post it.
  const claim = await env.DB.prepare(
    `UPDATE orders SET posted = 1, landing_page = ?, full_url = ?, source = ?, medium = ?, campaign = ?, content = ?,
       term = ?, referrer = ?, attribution_method = ? WHERE id = ? AND posted = 0`,
  ).bind(attr.landingPage, attr.fullUrl, attr.source, attr.medium, attr.campaign, attr.content, attr.term,
    attr.referrer, storedMethod, row.id).run();
  if (claim.meta.changes === 0) return;

  const rec = { ...row, items: JSON.parse(row.items || '[]') };
  const display = { ...attr };
  if (timedOut || journey.error) display.method = fallbackMethodLabel(journey, env.POST_MAX_WAIT_MINUTES || 10);

  const sheetRow = { ...row, landing_page: attr.landingPage, full_url: attr.fullUrl, source: attr.source, medium: attr.medium,
    campaign: attr.campaign, content: attr.content, term: attr.term, referrer: attr.referrer, attribution_method: storedMethod };

  const [slackRes, sheetRes] = await Promise.allSettled([
    postOrderMessage(rec, display, env),
    sendToSheet([sheetRow], env, { update: true }),
  ]);
  if (slackRes.status === 'rejected') {
    console.error('Slack post failed', row.name, slackRes.reason?.stack || slackRes.reason);
    // Let the per-minute job retry the bell, but not forever.
    if (Date.now() - Date.parse(row.created_at) < 60 * 60000) {
      await env.DB.prepare('UPDATE orders SET posted = 0 WHERE id = ?').bind(row.id).run();
    }
  } else if (slackRes.value) {
    await env.DB.prepare('UPDATE orders SET slack_ts = ? WHERE id = ?').bind(slackRes.value, row.id).run();
  }
  if (sheetRes.status === 'rejected') console.error('Sheet failed', row.name, sheetRes.reason?.message);
  // The bell is already out: a canvas failure must not re-post it (the hourly job retries the canvas).
  await refreshDashboard(env).catch((e) => console.error('Canvas update failed', row.name, e.message));
}

// Every minute: post held orders once Shopify's journey is ready, or after POST_MAX_WAIT_MINUTES.
async function processPending(env) {
  await ensureSchema(env);
  const { results } = await env.DB.prepare('SELECT * FROM orders WHERE posted = 0 ORDER BY created_at ASC LIMIT 20').all();
  const maxWaitMs = (Number(env.POST_MAX_WAIT_MINUTES) || 10) * 60000;
  let setupError = null; // once Shopify rejects our credentials/access, don't ask again for every order
  for (const row of results) {
    try {
      const journey = !hasShopifyCreds(env)
        ? { ready: false, visit: null, error: null }
        : setupError
          ? { ready: false, visit: null, error: setupError }
          : await fetchJourney({ name: row.name, admin_graphql_api_id: `gid://shopify/Order/${row.id}` }, env, 1);
      if (journey.error && !journey.error.transient) setupError = journey.error;
      const timedOut = Date.now() - Date.parse(row.created_at) > maxWaitMs;
      if (journey.ready || timedOut || setupError || !hasShopifyCreds(env)) {
        await finalizeOrder(env, row, journey, { timedOut: !journey.ready && hasShopifyCreds(env) });
      }
    } catch (e) {
      console.error('pending order failed', row.name, e.stack || e);
    }
  }
}

// Re-checks stored orders against Shopify's customer journey and fixes their attribution
// in the database, the canvas and the Google Sheet. Read-only on the Shopify side.
// Orders already attributed from the journey are skipped unless all=true.
// Each order can cost a Shopify lookup and a Slack edit; keep a run well under Cloudflare's per-run request limit.
async function recheckOrders(env, { days = 60, limit = 15, all = false } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const pending = all
    ? `1 = 1`
    : `(attribution_method IS NULL OR attribution_method NOT IN (${FINAL_METHODS.map((m) => `'${m}'`).join(', ')}))`;
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders WHERE posted = 1 AND created_at >= ? AND ${pending} ORDER BY created_at DESC LIMIT ?`,
  ).bind(since, limit).all();

  const changes = [];
  const updated = [];
  let notReady = 0;
  let checked = 0;
  let error = null;
  for (const o of results) {
    const journey = await fetchJourney({ name: o.name, admin_graphql_api_id: `gid://shopify/Order/${o.id}` }, env, 1);
    checked++;
    if (journey.error) {
      error = journey.error;
      if (!error.transient) break; // credentials / access problem: every other order would fail the same way
      notReady++;
      continue;
    }
    const { ready, visit } = journey;
    if (!ready && Date.now() - Date.parse(o.created_at) > GIVE_UP_DAYS * 86400000) {
      // Shopify never built this order's journey (e.g. no storefront visit): stop asking, keep landing_site data.
      await env.DB.prepare(`UPDATE orders SET attribution_method = 'journey_unavailable' WHERE id = ?`).bind(o.id).run();
      const row = { ...o, attribution_method: 'journey_unavailable' };
      updated.push(row);
      await editPost(env, o.slack_ts, row);
      continue;
    }
    if (!ready) { notReady++; continue; }
    // Posted before Shopify's journey was ready: its Slack footer still says so, even if the source didn't change.
    const wasFallback = !FINAL_METHODS.includes(o.attribution_method);
    if (!visit) {
      await env.DB.prepare(`UPDATE orders SET attribution_method = 'journey_no_visits' WHERE id = ?`).bind(o.id).run();
      const row = { ...o, attribution_method: 'journey_no_visits' };
      updated.push(row); // so the sheet's Attribution column matches
      if (wasFallback) await editPost(env, o.slack_ts, row);
      continue;
    }
    const a = resolveAttribution({ landingSite: o.full_url, referringSite: o.referrer, journeyVisit: visit, storefrontDomain: env.STOREFRONT_DOMAIN });
    await env.DB.prepare(
      `UPDATE orders SET landing_page = ?, full_url = ?, source = ?, medium = ?, campaign = ?, content = ?, term = ?,
         referrer = ?, attribution_method = ? WHERE id = ?`,
    ).bind(a.landingPage, a.fullUrl, a.source, a.medium, a.campaign, a.content, a.term, a.referrer, a.method, o.id).run();
    const row = { ...o, landing_page: a.landingPage, full_url: a.fullUrl, source: a.source, medium: a.medium,
      campaign: a.campaign, content: a.content, term: a.term, referrer: a.referrer, attribution_method: a.method };
    updated.push(row);
    const before = `${o.source} / ${o.medium}`;
    const after = `${a.source} / ${a.medium}`;
    const changed = before !== after || (o.campaign || '') !== (a.campaign || '') || (o.term || '') !== (a.term || '');
    if (changed) changes.push(`${o.name}: ${before} → ${after}${a.campaign ? ` [${a.campaign}${a.term ? ' · ' + a.term : ''}]` : ''}`);
    if (changed || wasFallback) await editPost(env, o.slack_ts, row, a);
  }

  let sheet = 'not configured';
  if (updated.length && env.SHEETS_WEBHOOK_URL) {
    try {
      const r = await sendToSheet(updated, env, { update: true });
      sheet = `updated ${r.updated ?? 0} rows, added ${r.added ?? 0}`;
    } catch (e) {
      sheet = `FAILED: ${e.message}`;
    }
  } else if (env.SHEETS_WEBHOOK_URL) sheet = 'nothing to update';
  if (updated.length) await refreshDashboard(env);

  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE posted = 1 AND created_at >= ? AND ${pending}`).bind(since).first();
  return { checked, updated: updated.length, notReady, changes, sheet, error, remaining: all ? 0 : left.n };
}

// Edits an order's Slack post to match the stored row. Never throws: a failed edit shouldn't stop a recheck.
async function editPost(env, ts, row, attr = attrFromRow(row)) {
  if (!ts) return;
  try {
    await updateOrderMessage(ts, { ...row, items: JSON.parse(row.items || '[]') }, attr, env, editedNote(env));
  } catch (e) {
    console.warn(`Slack edit failed for ${row.name}: ${e.message}`);
  }
}

function editedNote(env) {
  const when = new Intl.DateTimeFormat('en-US', { timeZone: env.STORE_TIMEZONE || 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date());
  return `Attribution updated from Shopify's visit data (${when})`;
}

// Rebuilds the Slack-post attribution from a stored order row.
function attrFromRow(r) {
  const parsed = parseLandingUrl(r.full_url);
  const unknown = r.source === '(unknown)';
  return {
    landingPage: r.landing_page, fullUrl: r.full_url, source: r.source, medium: r.medium,
    campaign: r.campaign, content: r.content, term: r.term, referrer: r.referrer,
    clickIds: parsed.clickIds, method: r.attribution_method || 'landing_site',
    inferred: unknown || r.source === '(direct)' || (!parsed.utm.source && r.attribution_method !== 'customer_journey'),
    inferredFrom: unknown ? 'no_visit_data' : r.source === '(direct)' ? 'direct' : parsed.clickIds.length ? 'click_id' : 'referrer',
    urlRebuilt: false,
  };
}

// Finds existing order posts in the channel and edits them to match the stored (corrected) data.
// Needs the channels:history scope (groups:history for a private channel).
async function fixSlackPosts(env, { days = 60, all = false, offset = 0 } = {}) {
  await ensureSchema(env);
  const oldest = String(Math.floor((Date.now() - days * 86400000) / 1000));
  const found = new Map(); // order name -> { ts, stale }
  let cursor;
  for (let page = 0; page < 5; page++) {
    const h = await slackApi('conversations.history', { channel: env.SLACK_CHANNEL_ID, oldest, limit: 200, cursor }, env);
    for (const m of h.messages || []) {
      if (!m.bot_id) continue;
      const match = /^New online order (#\S+) —/.exec(m.text || ''); // skips [TEST] posts
      // Footer still says the journey wasn't ready, though the stored row may have been corrected since.
      const stale = JSON.stringify(m.blocks || []).includes('visit data not ready');
      if (match && !found.has(match[1])) found.set(match[1], { ts: m.ts, stale });
    }
    cursor = h.response_metadata?.next_cursor;
    if (!cursor || !h.has_more) break;
  }

  const fixed = [];
  const notFound = [];
  let remaining = 0;
  let skipped = 0;
  for (const [name, { ts, stale }] of found) {
    const row = await env.DB.prepare('SELECT * FROM orders WHERE name = ?').bind(name).first();
    if (!row) { notFound.push(name); continue; }
    if (!all && row.slack_ts === ts && !stale) continue; // linked and up to date
    if (stale && !FINAL_METHODS.includes(row.attribution_method)) continue; // still waiting on Shopify
    if (skipped < offset) { skipped++; continue; } // edited by an earlier ?all=1 run
    if (fixed.length >= 30) { remaining++; continue; } // stay under Cloudflare's per-run request limit
    await updateOrderMessage(ts, { ...row, items: JSON.parse(row.items || '[]') }, attrFromRow(row), env, editedNote(env));
    await env.DB.prepare('UPDATE orders SET slack_ts = ? WHERE id = ?').bind(ts, row.id).run();
    fixed.push(`${name}: ${row.source} / ${row.medium}`);
  }
  return { scanned: found.size, fixed, notFound, remaining };
}

function sampleOrder(env) {
  return {
    id: 1000000000001,
    name: '#TEST-1001',
    source_name: 'web',
    created_at: new Date().toISOString(),
    total_price: '54.00',
    currency: env.CURRENCY || 'USD',
    landing_site:
      '/pages/smitten-with-the-small-stuff?&utm_source=meta&utm_medium=paid-social&utm_campaign=sales-excl-customers&utm_term=smitten-if-your-vibe-cali-7s&utm_content=sales-LAL-customers',
    referring_site: 'https://l.facebook.com/',
    line_items: [
      { title: 'Sample Product A', variant_title: '12-pack', quantity: 2 },
      { title: 'Sample Product B', variant_title: null, quantity: 1 },
    ],
  };
}
