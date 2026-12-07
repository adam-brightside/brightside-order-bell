// End-to-end test support: runs the real Worker against an in-memory SQLite database (standing in
// for D1) and fake Shopify, Slack and Google Sheets endpoints. Needs Node 22.5+ (node:sqlite).
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { timing as trafficTiming } from '../../src/traffic.js';

// No real waiting between Shopify report queries in tests
Object.assign(trafficTiming, { pauseMs: 0, retryMs: [0, 0, 0] });

let DatabaseSync = null;
try {
  process.removeAllListeners('warning'); // node:sqlite prints an "experimental" warning
  ({ DatabaseSync } = await import('node:sqlite'));
} catch { /* older Node: e2e tests are skipped */ }
export const sqliteAvailable = !!DatabaseSync;

const schema = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  return {
    raw: db,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a.map((v) => (v === undefined ? null : v)); return stmt; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
      };
      return stmt;
    },
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

// A fresh world per test: database, env, fake services and helpers to drive the Worker.
export async function createWorld() {
  const worker = (await import('../../src/index.js')).default;
  const db = makeDb();
  const w = {
    db,
    journeys: new Map(), // order gid -> customerJourneySummary, or a function returning one / a Response
    shopifyOrders: [], // what Shopify's orders query returns, as webhook-style orders (see order())
    // Fake Anthropic Messages API: `reply` is the text Claude returns, or a function returning a Response
    // Fake Meta Marketing API insights rows ({ date_start, campaign_id, campaign_name, spend, ... }), or error
    meta: { rows: [], adRows: [], error: null, requests: [] }, // adRows: what level=ad insights return
    // Fake Klaviyo reporting: values-report results per kind, and names by ID
    klaviyo: { campaign: [], flow: [], names: {}, requests: [], error: null, ownCampaigns: [], ownFlows: [],
      metrics: [], // [{ id, name, integration }] for the metrics list
      counts: {}, // metric id -> daily counts returned by metric-aggregates (the same every week)
    },
    // Fake Vibe Developer Platform: report rows, how many polls before READY, and every request seen
    // Fake ShopifyQL: query text -> { tableData, parseErrors } (or { errors } for a GraphQL error)
    shopifyql: () => ({ tableData: { columns: [], rows: [] }, parseErrors: [] }),
    slashReplies: [], // bodies posted to a slash command's response_url
    slackCalls: [], // every Slack Web API call: { method, ...params }
    slackThreads: {}, // 'channel:thread_ts' -> people's messages in that thread, for conversations.replies
    vibe: { rows: [], pollsUntilReady: 1, advertisers: ['adv-1'], tokenError: null, requests: [] },
    // Fake Google: gsc(body) / ga4(body) return rows for a Search Console query / GA4 runReport
    google: { requests: [], sites: [{ siteUrl: 'sc-domain:drinkbrightside.com', permissionLevel: 'siteRestrictedUser' }],
      gsc: () => [], ga4: () => [], tokenError: null },
    anthropic: { reply: '• Orders rose 25% on meta / paid-social.\n• Suggested action: keep the top ad running.', requests: [] },
    slackPosts: [], // { ts, text, blocks }
    slackEdits: [],
    slackFail: {}, // Slack method -> error code to return
    sheet: new Map(), // order id -> row
    env: {
      DB: db, ADMIN_KEY: 'admin', SHOPIFY_WEBHOOK_SECRET: 'whsec', SLACK_BOT_TOKEN: 'xoxb', SHEETS_SECRET: 's',
      SHOPIFY_CLIENT_ID: 'id', SHOPIFY_CLIENT_SECRET: 'secret', SHOPIFY_STORE: 'brightside.myshopify.com',
      STOREFRONT_DOMAIN: 'drinkbrightside.com', SLACK_CHANNEL_ID: 'C1', STORE_TIMEZONE: 'America/New_York',
      WEEK_START: '1', ONLINE_SOURCE_NAMES: 'web', ATTRIBUTION: 'last_non_direct', DASHBOARD_MODE: 'canvas',
      CURRENCY: 'USD', POST_MAX_WAIT_MINUTES: '10', SHEETS_WEBHOOK_URL: 'https://script.google.com/macros/s/x/exec',
    },
  };
  let ts = 1000;

  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.includes('/admin/oauth/access_token')) return json({ access_token: 'tok', scope: w.shopifyScope || 'read_orders', expires_in: 86399 });
    if (url.includes('/graphql.json')) {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes('shopifyqlQuery')) {
        const r = w.shopifyql(variables.q);
        return json(r.errors ? r : { data: { shopifyqlQuery: r } });
      }
      if (query.includes('orders(first')) {
        const nodes = [...w.shopifyOrders].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((o) => ({
          id: o.admin_graphql_api_id, legacyResourceId: String(o.id), name: o.name, createdAt: o.created_at,
          sourceName: o.source_name, test: !!o.test,
          totalPriceSet: { shopMoney: { amount: o.total_price, currencyCode: o.currency } },
          lineItems: { nodes: o.line_items.map((li) => ({ title: li.title, variantTitle: li.variant_title, quantity: li.quantity })) },
        }));
        return json({ data: { orders: { nodes } } });
      }
      let s = w.journeys.get(variables?.id);
      if (typeof s === 'function') s = s();
      if (s instanceof Response) return s;
      return json({ data: { order: { customerJourneySummary: s ?? { ready: false } } } });
    }
    if (url.startsWith('https://slack.com/api/')) {
      const method = url.split('/api/')[1];
      const p = Object.fromEntries(new URLSearchParams(init.body));
      w.slackCalls.push({ method, ...p });
      if (w.slackFail[method]) return json({ ok: false, error: w.slackFail[method] });
      if (method === 'chat.postMessage') {
        const post = { ts: String(++ts), channel: p.channel, thread_ts: p.thread_ts, text: p.text, blocks: JSON.parse(p.blocks || '[]') };
        w.slackPosts.push(post);
        return json({ ok: true, ts: post.ts });
      }
      if (method === 'chat.update') {
        w.slackEdits.push(p.ts);
        Object.assign(w.slackPosts.find((m) => m.ts === p.ts) || {}, { text: p.text, blocks: JSON.parse(p.blocks || '[]') });
        return json({ ok: true });
      }
      if (method === 'conversations.replies') {
        // the people's messages in the thread (w.slackThreads) plus the bell's own posts in it
        const people = w.slackThreads[`${p.channel}:${p.ts}`] || [];
        const bell = w.slackPosts.filter((m) => m.channel === p.channel && m.thread_ts === p.ts).map((m) => ({ ...m, user: 'UBELL', bot_id: 'B1' }));
        return json({ ok: true, messages: [...people, ...bell] });
      }
      if (method === 'conversations.history') {
        return json({ ok: true, has_more: false, messages: [...w.slackPosts].reverse().map((m) => ({ ...m, bot_id: 'B1' })) });
      }
      if (method === 'conversations.canvases.create') return json({ ok: true, canvas_id: 'F1' });
      return json({ ok: true });
    }
    if (url.startsWith('https://graph.facebook.com/')) {
      w.meta.requests.push(url);
      if (w.meta.error) return json({ error: { message: w.meta.error } }, 400);
      if (new URL(url).searchParams.get('level') === 'ad') {
        const { since } = JSON.parse(new URL(url).searchParams.get('time_range'));
        return json({ data: w.meta.adRows.filter((r) => !r.week || r.week === since) });
      }
      return json({ data: w.meta.rows });
    }
    if (url.startsWith('https://a.klaviyo.com/api/')) {
      const path = url.slice('https://a.klaviyo.com/api/'.length);
      w.klaviyo.requests.push({ path, headers: init.headers, body: init.body && JSON.parse(init.body) });
      if (w.klaviyo.error) return json({ errors: [{ detail: w.klaviyo.error }] }, 403);
      if (path.startsWith('metrics/')) {
        return json({ data: w.klaviyo.metrics.map((m) => ({ type: 'metric', id: m.id, attributes: { name: m.name, integration: { name: m.integration } } })), links: { next: null } });
      }
      // Lists of our own campaigns and flows (names only)
      if (path.startsWith('campaigns/?') || path.startsWith('flows/?')) {
        const list = path.startsWith('campaigns') ? w.klaviyo.ownCampaigns : w.klaviyo.ownFlows;
        return json({ data: list.map((name, i) => ({ id: `x${i}`, attributes: { name } })), links: { next: null } });
      }
      if (path === 'metric-aggregates/') {
        // One bucket per day in the filter range; counts[id] are the daily counts of every week (day 1, day 2, ...).
        const { metric_id: id, filter } = JSON.parse(init.body).data.attributes;
        const from = /datetime,([\d-]+)T/.exec(filter[0])[1];
        const to = /datetime,([\d-]+)T/.exec(filter[1])[1];
        const dates = [];
        const count = [];
        for (let d = new Date(`${from}T00:00:00Z`), i = 0; d.toISOString().slice(0, 10) < to; d.setUTCDate(d.getUTCDate() + 1), i++) {
          dates.push(`${d.toISOString().slice(0, 10)}T00:00:00-05:00`);
          count.push((w.klaviyo.counts[id] || [])[i % 7] || 0);
        }
        return json({ data: { attributes: { dates, data: [{ dimensions: [], measurements: { count } }] } } });
      }
      const report = /^(campaign|flow)-values-reports\//.exec(path);
      if (report) return json({ data: { attributes: { results: w.klaviyo[report[1]] } } });
      const id = /^(?:campaign|flow)s\/([^/]+)\//.exec(path)?.[1];
      return json({ data: { id, attributes: { name: w.klaviyo.names[id] || id } } });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const assertion = new URLSearchParams(String(init.body)).get('assertion');
      w.google.requests.push({ url, assertion });
      if (w.google.tokenError) return json({ error: 'invalid_grant', error_description: w.google.tokenError }, 400);
      return json({ access_token: 'g-token', expires_in: 3600 });
    }
    if (url.startsWith('https://searchconsole.googleapis.com/') || url.startsWith('https://analyticsdata.googleapis.com/')) {
      const body = init.body ? JSON.parse(init.body) : null;
      w.google.requests.push({ url, body, auth: init.headers?.Authorization });
      if (url.endsWith('/webmasters/v3/sites')) return json({ siteEntry: w.google.sites });
      if (url.includes('/searchAnalytics/query')) {
        const r = w.google.gsc(body);
        return r.error ? json({ error: { message: r.error } }, r.status || 403) : json({ rows: r });
      }
      const r = w.google.ga4(body);
      return r.error ? json({ error: { message: r.error } }, r.status || 403) : json({ rows: r });
    }
    if (url.startsWith('https://api.vibe.co/')) {
      const path = url.slice('https://api.vibe.co'.length);
      w.vibe.requests.push({ path, method: init.method || 'GET', headers: init.headers, body: init.body });
      if (path === '/oauth2/token') {
        if (w.vibe.tokenError) return json({ error: 'invalid_client', error_description: w.vibe.tokenError }, 401);
        return json({ access_token: 'vibe-token', token_type: 'Bearer', expires_in: 1800 });
      }
      if (path.startsWith('/advertisers')) return json({ data: w.vibe.advertisers.map((id) => ({ id, name: 'Brightside' })), total: 1, limit: 100, offset: 0 });
      if (path === '/reports') return json({ id: 'r1', status: 'CREATED', created_at: '2026-11-30T11:00:00Z' }, 201);
      if (path === '/reports/r1') {
        const polls = w.vibe.requests.filter((r) => r.path === '/reports/r1').length;
        return polls >= w.vibe.pollsUntilReady
          ? json({ id: 'r1', status: 'READY', download_url: 'https://files.vibe.test/r1.json', created_at: '2026-11-30T11:00:00Z' })
          : json({ id: 'r1', status: 'PROCESSING', created_at: '2026-11-30T11:00:00Z' });
      }
    }
    if (url === 'https://files.vibe.test/r1.json') return json(w.vibe.rows);
    if (url.startsWith('https://hooks.slack.com/commands/')) {
      w.slashReplies.push(JSON.parse(init.body));
      return new Response('ok');
    }
    if (url.startsWith('https://api.anthropic.com/')) {
      w.anthropic.requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      const r = w.anthropic.reply;
      if (typeof r === 'function') return r();
      return json({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: r }], usage: { input_tokens: 10, output_tokens: 10 },
      });
    }
    if (url.startsWith('https://script.google.com/')) {
      const b = JSON.parse(init.body);
      let added = 0;
      let updated = 0;
      for (const o of b.orders) {
        if (!w.sheet.has(o.id)) { w.sheet.set(o.id, o); added++; } else if (b.update) { w.sheet.set(o.id, o); updated++; }
      }
      return json({ ok: true, added, updated });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  Object.assign(w, {
    async webhook(order) {
      const body = JSON.stringify(order);
      const hmac = crypto.createHmac('sha256', w.env.SHOPIFY_WEBHOOK_SECRET).update(body).digest('base64');
      const waits = [];
      const req = new Request('https://bell/webhooks/shopify/orders-create', { method: 'POST', body, headers: { 'x-shopify-hmac-sha256': hmac } });
      const res = await worker.fetch(req, w.env, { waitUntil: (p) => waits.push(p) });
      await Promise.all(waits);
      return res;
    },
    // minute = the minute of the hour the cron fires at (the catch-up job runs on multiples of 5)
    // `at` can also be a Date, for tests that need a particular day and hour
    tick: (cron = '* * * * *', minute = 1) => {
      const t = minute instanceof Date ? minute : new Date();
      if (!(minute instanceof Date)) t.setUTCMinutes(minute, 0, 0);
      return worker.scheduled({ cron, scheduledTime: t.getTime() }, w.env, { waitUntil() {} });
    },
    async ingest(body, key = w.env.INGEST_KEY) {
      const req = new Request('https://bell/ingest/spend', { method: 'POST', body: JSON.stringify(body), headers: { 'x-ingest-key': key || '' } });
      const res = await worker.fetch(req, w.env, {});
      return { status: res.status, text: await res.text() };
    },
    async admin(path) {
      const res = await worker.fetch(new Request(`https://bell${path}`, { method: 'POST', headers: { 'x-admin-key': 'admin' } }), w.env, {});
      return res.text();
    },
    // Stores an order directly, for tests about reporting rather than the bell
    insertOrder({ id, createdAt, localDate, cents = 4000, source = 'meta', medium = 'paid-social', campaign = null, term = null, method = 'customer_journey' }) {
      db.raw.prepare(`INSERT INTO orders (id, name, created_at, local_date, total_cents, currency, items, source, medium, campaign, term, attribution_method, posted)
        VALUES (?, ?, ?, ?, ?, 'USD', '["1× Guava Glow (12 Pack)"]', ?, ?, ?, ?, ?, 1)`)
        .run(String(id), `#${id}`, createdAt, localDate, cents, source, medium, campaign, term, method);
    },
    row: (id) => db.raw.prepare('SELECT * FROM orders WHERE id = ?').get(String(id)),
    footer: (post) => post.blocks.filter((b) => b.type === 'context').map((b) => b.elements[0].text).join(' | '),
  });
  return w;
}

export function order(id, minutesAgo = 0, extra = {}) {
  return {
    id, name: `#${id}`, admin_graphql_api_id: `gid://shopify/Order/${id}`, source_name: 'web', total_price: '40.00',
    currency: 'USD', created_at: new Date(Date.now() - minutesAgo * 60000).toISOString(), landing_site: '/', referring_site: null,
    line_items: [{ title: 'Guava Glow', variant_title: '12-pack', quantity: 1 }], ...extra,
  };
}

export const META_VISIT = {
  landingPage: 'https://drinkbrightside.com/?utm_source=meta&utm_medium=paid-social&utm_campaign=c1',
  referrerUrl: null, occurredAt: '2026-11-01T10:00:00Z', utmParameters: { source: 'meta', medium: 'paid-social', campaign: 'c1' },
};
export const ready = (visit = META_VISIT) => ({ ready: true, lastVisit: visit, firstVisit: visit, moments: { nodes: [] } });
