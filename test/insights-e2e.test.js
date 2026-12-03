import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable, order, ready } from './support/fake-world.js';
import { parseItem } from '../src/insights.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

const NOW = new Date('2026-11-30T13:00:00Z'); // Mon Nov 30, 8am New York: last week = Nov 23–29

const digestText = async (w) => {
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, NOW);
  const post = w.slackPosts.at(-1);
  return post.blocks.map((b) => b.text?.text || b.elements?.[0]?.text || '').join('\n');
};
const sentToClaude = (w) => JSON.parse(w.anthropic.requests.at(-1).body.messages[0].content);

test('order lines parse into product and quantity', () => {
  assert.deepEqual(parseItem('2× Guava Glow (12 Pack)'), { qty: 2, product: 'Guava Glow (12 Pack)' });
  assert.deepEqual(parseItem('Mystery'), { qty: 1, product: 'Mystery' });
});

test('the webhook stores discount codes, total discount and order tags', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/500', ready());
  await w.webhook(order(500, 0, {
    discount_codes: [{ code: 'bfcm25', amount: '12.25', type: 'percentage' }],
    total_discounts: '12.25',
    tags: 'Subscription First Order, Skio',
  }));
  const r = w.row(500);
  assert.deepEqual([r.discount_codes, r.discount_cents, r.tags], ['["BFCM25"]', 1225, 'Subscription First Order, Skio']);
});

test('orders without those fields (catch-up, older orders) store null, not empty', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/501', ready());
  await w.webhook(order(501));
  const r = w.row(501);
  assert.deepEqual([r.discount_codes, r.discount_cents, r.tags], [null, null, null]);
});

async function insightsWorld() {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST', ANTHROPIC_API_KEY: 'sk-test' });
  const add = (id, day, hourUtc, items, { codes = null, tags = null, page = 'https://drinkbrightside.com/pages/brightside-25-off', cents = 4674 } = {}) => {
    w.insertOrder({ id, createdAt: `${day}T${hourUtc}:00:00Z`, localDate: day, cents });
    w.db.raw.prepare('UPDATE orders SET items = ?, discount_codes = ?, tags = ?, landing_page = ? WHERE id = ?')
      .run(JSON.stringify(items), codes && JSON.stringify(codes), tags, page, String(id));
  };
  // last week (Nov 23 = Mon … Nov 29 = Sun)
  add(1, '2026-11-23', '15', ['2× Guava Glow (12 Pack)', '1× SavedBy Package Protection (Tier 1)'], { codes: ['BFCM25'], tags: 'Subscription First Order' });
  add(2, '2026-11-27', '15', ['1× Guava Glow (12 Pack)'], { codes: ['BFCM25'], tags: '' });
  add(3, '2026-11-27', '23', ['1× Strawberry Sunshine (24 Pack)'], { codes: [], tags: 'Subscription Recurring Order' });
  add(4, '2026-11-28', '08', ['1× Feel-Good Sampler 4-Pack'], { page: 'https://drinkbrightside.com/' }); // before recording started
  // the week before
  add(5, '2026-11-18', '15', ['1× Guava Glow (12 Pack)']);
  return w;
}

test('digest shows product mix, landing pages and orders by day', { skip }, async () => {
  const w = await insightsWorld();
  const text = await digestText(w);
  assert.match(text, /• Guava Glow \(12 Pack\): 3 \(\+200%\)/);
  assert.match(text, /• Strawberry Sunshine \(24 Pack\): 1 \(new\)/);
  assert.doesNotMatch(text, /Package Protection/, 'add-ons are not products');
  assert.match(text, /• \/pages\/brightside-25-off: 3 orders \(\+200%\)/);
  assert.match(text, /\*Orders by day:\* Mon 1 · Tue 0 · Wed 0 · Thu 0 · Fri 2 · Sat 1 · Sun 0/);
  const facts = sentToClaude(w);
  assert.deepEqual(facts.orders_by_time_of_day.map((x) => x.time_of_day).sort(),
    ['evening (6pm–12am)', 'morning (6am–12pm)', 'night (12am–6am)'], 'store-time hours: 10am, 10am, 6pm, 3am');
});

test('digest shows discount codes and subscription-tagged orders, with a note on partial data', { skip }, async () => {
  const w = await insightsWorld();
  const text = await digestText(w);
  assert.match(text, /\*Subscription-tagged orders:\* 2 of 3 \(66\.7%\)/);
  assert.match(text, /\*Discount codes:\* used on 2 of 3 orders \(66\.7%\)/);
  assert.match(text, /• BFCM25: 2 orders · \$93\.48/);
  assert.match(text, /recorded for 3 of last week's 4 orders/);
});

test('before any order carries the new fields, the digest says when they will appear', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST' });
  w.insertOrder({ id: 9, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24' });
  const text = await digestText(w);
  assert.match(text, /start being recorded with this update/);
  assert.doesNotMatch(text, /Discount codes:/);
});

test('site funnel and list growth come from Klaviyo, preferring Shopify\'s copy of a metric', { skip }, async () => {
  const w = await insightsWorld();
  Object.assign(w.env, { KLAVIYO_API_KEY: 'pk_test', KLAVIYO_CONVERSION_METRIC_ID: 'S4BKGy' });
  w.klaviyo.metrics = [
    { id: 'VP', name: 'Viewed Product', integration: 'Klaviyo' },
    { id: 'ATC-API', name: 'Added to Cart', integration: 'API' },
    { id: 'ATC', name: 'Added to Cart', integration: 'Shopify' },
    { id: 'CS', name: 'Checkout Started', integration: 'Shopify' },
    { id: 'PO', name: 'Placed Order', integration: 'Shopify' },
    { id: 'SUB', name: 'Subscribed to Email Marketing', integration: 'Klaviyo' },
    { id: 'UNSUB', name: 'Unsubscribed from Email Marketing', integration: 'Klaviyo' },
  ];
  w.klaviyo.counts = { VP: [100, 100], ATC: [10, 10], 'ATC-API': [999], CS: [5, 3], PO: [2, 2], SUB: [7, 5], UNSUB: [1] };
  const text = await digestText(w);
  assert.match(text, /• Product views 200 → add to cart 20 \(10\.0%\) → checkout 8 \(40\.0%\) → orders 4 \(50\.0%\)/);
  assert.match(text, /\*List growth:\* email \+12 \/ -1/);
  assert.match(text, /SMS \+n\/a/, 'a metric the account lacks shows as n/a, not 0');
  const agg = w.klaviyo.requests.filter((r) => r.path === 'metric-aggregates/').map((r) => r.body.data.attributes);
  assert.ok(agg.every((a) => a.timezone === 'America/New_York'));
  assert.ok(agg.every((a) => a.filter[0] === 'greater-or-equal(datetime,2026-11-02T00:00:00)' && a.filter[1] === 'less-than(datetime,2026-11-30T00:00:00)'),
    'one request per metric covers the last four weeks');
  assert.doesNotMatch(text, /Subscriptions \(Skio\)/, 'no Skio metrics, no subscription section');
});

test('Skio subscription events from Klaviyo: week, week before, last 4 weeks, and a failed-payment flag', { skip }, async () => {
  const w = await insightsWorld();
  Object.assign(w.env, { KLAVIYO_API_KEY: 'pk_test', KLAVIYO_CONVERSION_METRIC_ID: 'S4BKGy', ANTHROPIC_API_KEY: 'sk-test' });
  w.klaviyo.metrics = [
    { id: 'NEW', name: 'Skio: New Subscription Created', integration: 'API' },
    { id: 'CAN', name: 'Skio: Subscription Cancelled', integration: 'API' },
    { id: 'REN', name: 'Skio: Subscription Renewed', integration: 'API' },
    { id: 'FAIL', name: 'Skio: Billing Attempt Failed', integration: 'API' },
  ];
  w.klaviyo.counts = { NEW: [3, 1], CAN: [1, 1], REN: [2, 2], FAIL: [1, 1] };
  const text = await digestText(w);
  assert.match(text, /\*Subscriptions \(Skio\):\* \+4 new · −2 cancelled · net \+2 · 4 renewals · 2 failed payments/);
  assert.match(text, /Last 4 weeks: \+16 · −8 · 16 renewals · 8 failed \(33\.3% of charges\)/);
  const facts = JSON.stringify(w.anthropic.requests.at(-1)?.body || {});
  assert.match(facts, /subscriptions_skio/);
  assert.match(facts, /Failed subscription payments: 8 renewal charges failed/);
});

async function vibeWorld() {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST', VIBE_CLIENT_ID: 'cid', VIBE_CLIENT_SECRET: 'csecret' });
  w.vibe.rows = [
    { impression_date: '2026-11-24', impression_time: '2026-11-24T00:00:00.000', campaign_id: 'vc1', campaign_name: 'Holiday CTV',
      spend: 120.5, impressions: 15000.0, households: 9000.0, completed_views: 14000.0, number_of_purchases: 3.0, amount_of_purchases: 150.0 },
    { impression_date: '2026-11-25', impression_time: '2026-11-25T00:00:00.000', campaign_id: 'vc1', campaign_name: 'Holiday CTV',
      spend: 79.5, impressions: 10000.0, households: 6000.0, completed_views: 9000.0, number_of_purchases: 1.0, amount_of_purchases: 46.74 },
  ];
  return w;
}

test('Vibe: client-credentials token, async report, download, saved with Vibe\'s purchase counts', { skip }, async () => {
  const w = await vibeWorld();
  w.vibe.pollsUntilReady = 2;
  const { syncVibeSpend } = await import('../src/vibe.js');
  const r = await syncVibeSpend(w.env, '2026-11-16', '2026-11-29', { pollMs: 1 });
  assert.deepEqual(r, { saved: 2 });
  const token = w.vibe.requests[0];
  assert.equal(token.path, '/oauth2/token');
  assert.equal(token.headers.Authorization, `Basic ${btoa('cid:csecret')}`);
  assert.match(String(token.body), /grant_type=client_credentials&scope=reporting%3Aread\+advertisers%3Aread/);
  const create = w.vibe.requests.find((x) => x.path === '/reports');
  assert.equal(create.headers['X-Vibe-Revision'], '2026-06-01');
  assert.equal(create.headers.Authorization, 'Bearer vibe-token');
  const body = JSON.parse(create.body);
  assert.deepEqual([body.start_date, body.end_date, body.timezone, body.granularity, body.advertiser_ids],
    ['2026-11-16', '2026-11-30', 'America/New_York', 'DAY', ['adv-1']], 'end_date is exclusive');
  assert.equal(w.vibe.requests.filter((x) => x.path === '/reports/r1').length, 2);
  const saved = w.db.raw.prepare('SELECT * FROM ad_spend ORDER BY date').all();
  assert.deepEqual(saved.map((s) => [s.platform, s.spend_cents, s.platform_purchases, s.platform_revenue_cents]),
    [['vibe', 12050, 3, 15000], ['vibe', 7950, 1, 4674]]);
  assert.deepEqual(JSON.parse(saved[0].extra), { households: 9000, completed_views: 14000 });
});

test('Vibe in the digest: spend plus Vibe\'s own purchase count, kept apart from tracked revenue', { skip }, async () => {
  const w = await vibeWorld();
  const { syncVibeSpend } = await import('../src/vibe.js');
  await syncVibeSpend(w.env, '2026-11-16', '2026-11-29', { pollMs: 1 });
  const text = await digestText(w);
  assert.match(text, /• vibe: \$200\.00 spend · 0 tracked orders · \$0\.00 · \*ROAS 0\.00x\*/);
  assert.match(text, /vibe's own count: 4 purchases · \$196\.74 · 0\.98x/);
  assert.match(text, /Vibe's own purchase count .* overlaps with every other channel/);
});

test('Vibe failures are reported, not hidden', { skip }, async () => {
  const w = await vibeWorld();
  const { syncVibeSpend } = await import('../src/vibe.js');
  w.vibe.tokenError = 'Client authentication failed.';
  await assert.rejects(syncVibeSpend(w.env, '2026-11-16', '2026-11-29', { pollMs: 1 }), /Vibe token request failed \(401\): Client authentication failed/);
  w.vibe.tokenError = null;
  w.vibe.pollsUntilReady = 99;
  await assert.rejects(syncVibeSpend(w.env, '2026-11-16', '2026-11-29', { pollMs: 1, maxPolls: 3 }), /still PROCESSING after 3 checks/);
  Object.assign(w.env, { ADMIN_KEY: 'admin' });
  w.vibe.tokenError = 'Client authentication failed.';
  assert.match(await w.admin('/admin/spend-check'), /Vibe: FAILED: Vibe token request failed/);
});

test('an ad_spend table from before Vibe support gets the new columns', { skip }, async () => {
  const w = await createWorld();
  w.db.raw.exec('DROP TABLE ad_spend');
  w.db.raw.exec(`CREATE TABLE ad_spend (platform TEXT NOT NULL, date TEXT NOT NULL, campaign_id TEXT NOT NULL, campaign_name TEXT,
    spend_cents INTEGER NOT NULL, impressions INTEGER, clicks INTEGER, updated_at TEXT, PRIMARY KEY (platform, date, campaign_id))`);
  const { saveSpend } = await import('../src/spend.js?fresh-module');
  await saveSpend(w.env, 'vibe', [{ date: '2026-11-24', campaign_id: 'v', spend: 1, platform_purchases: 2, platform_revenue: 3 }]);
  assert.deepEqual({ ...w.db.raw.prepare('SELECT platform_purchases, platform_revenue_cents FROM ad_spend').get() },
    { platform_purchases: 2, platform_revenue_cents: 300 });
});
