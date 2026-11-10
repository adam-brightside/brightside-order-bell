import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable, order, ready } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
const realConsole = { ...console };
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });
process.on('exit', () => Object.assign(console, realConsole));

test('journey ready at webhook time → one bell with customer_journey', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/1', ready());
  await w.webhook(order(1));
  assert.equal(w.slackPosts.length, 1);
  assert.match(w.footer(w.slackPosts[0]), /attribution: customer_journey/);
  assert.equal(w.row(1).source, 'meta');
  assert.equal(w.sheet.get('1').source, 'meta');
});

test('late journey → bell at 10 min, then the post, row and sheet are corrected', { skip }, async () => {
  const w = await createWorld();
  await w.webhook(order(2, 11));
  assert.equal(w.slackPosts.length, 0, 'held while waiting');
  await w.tick();
  assert.equal(w.slackPosts.length, 1);
  assert.match(w.footer(w.slackPosts[0]), /not ready after 10 min; this post updates/);

  w.journeys.set('gid://shopify/Order/2', ready());
  await w.tick();
  assert.match(w.footer(w.slackPosts[0]), /attribution: customer_journey .*Attribution updated/);
  assert.equal(w.row(2).attribution_method, 'customer_journey');
  assert.equal(w.sheet.get('2').source, 'meta');
});

test('webhook retry → one post', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/3', ready());
  await w.webhook(order(3));
  await w.webhook(order(3));
  assert.equal(w.slackPosts.length, 1);
});

test('Shopify setup error → posts at once with the error, recheck stops', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/4', () => new Response('[API] Access denied', { status: 403 }));
  await w.webhook(order(4));
  assert.match(w.footer(w.slackPosts[0]), /Shopify lookup failed: Shopify API 403/);
  assert.match(await w.admin('/admin/recheck?days=3'), /Stopped early/);
});

test('test orders are posted but never stored', { skip }, async () => {
  const w = await createWorld();
  await w.admin('/admin/test');
  await w.webhook(order(5, 0, { test: true }));
  assert.equal(w.slackPosts.length, 2);
  assert.equal(w.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('canvas update fails after the bell → no duplicate bell posts', { skip }, async () => {
  const w = await createWorld();
  w.db.raw.prepare("INSERT INTO meta (key, value) VALUES ('canvas_id', 'F1')").run();
  w.slackFail['canvases.edit'] = 'ratelimited';
  w.journeys.set('gid://shopify/Order/6', ready());
  await w.webhook(order(6));
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal(w.slackPosts.length, 1);
  assert.equal(w.row(6).slack_ts, w.slackPosts[0].ts);
});

test('malformed landing page from Shopify still rings the bell', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/7', ready({ landingPage: 'https://', referrerUrl: null, utmParameters: { source: 'meta', medium: 'paid-social' } }));
  await w.webhook(order(7));
  assert.equal(w.slackPosts.length, 1);
  assert.equal(w.row(7).source, 'meta');
});

test('fix-slack ?all=1 works through more than 30 posts', { skip }, async () => {
  const w = await createWorld();
  for (let id = 100; id < 135; id++) { w.journeys.set(`gid://shopify/Order/${id}`, ready()); await w.webhook(order(id)); }
  const first = await w.admin('/admin/fix-slack?days=3&all=1');
  assert.match(first, /Edited 30/);
  const next = /offset=(\d+)/.exec(first);
  assert.ok(next, first);
  const second = await w.admin(`/admin/fix-slack?days=3&all=1&offset=${next[1]}`);
  assert.match(second, /Edited 5[\s\S]*All done/);
  assert.equal(new Set(w.slackEdits).size, 35);
});

test('late journey with no visits → post and sheet both say journey_no_visits', { skip }, async () => {
  const w = await createWorld();
  await w.webhook(order(8, 11));
  await w.tick();
  w.journeys.set('gid://shopify/Order/8', { ready: true, lastVisit: null, firstVisit: null, moments: { nodes: [] } });
  await w.tick();
  assert.match(w.footer(w.slackPosts[0]), /attribution: journey_no_visits/);
  assert.equal(w.row(8).attribution_method, 'journey_no_visits');
  assert.equal(w.sheet.get('8').attribution, 'journey_no_visits');
});

test('missed webhook → the 5-minute catch-up rings the order once', { skip }, async () => {
  const w = await createWorld();
  w.shopifyOrders.push(order(20, 3)); // in Shopify, but the webhook never came
  w.journeys.set('gid://shopify/Order/20', ready());
  await w.tick('* * * * *', 1);
  assert.equal(w.slackPosts.length, 0, 'catch-up only runs on multiples of 5 minutes');
  await w.tick('* * * * *', 5);
  assert.equal(w.slackPosts.length, 1);
  assert.match(w.slackPosts[0].text, /#20/);
  assert.equal(w.row(20).source, 'meta');
  await w.tick('* * * * *', 10);
  await w.webhook(order(20, 3)); // a late webhook delivery
  assert.equal(w.slackPosts.length, 1, 'never rung twice');
});

test('catch-up leaves alone orders already rung, skipped sources and Shopify test orders', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/21', ready());
  const received = order(21, 3);
  await w.webhook(received);
  w.shopifyOrders.push(received, order(22, 3, { source_name: 'subscription_contract' }), order(23, 3, { test: true }));
  await w.tick('0 * * * *');
  await w.tick('* * * * *', 5);
  assert.equal(w.slackPosts.length, 1);
  assert.equal(w.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
});

test('orders-check reports what happened to each Shopify order', { skip }, async () => {
  const w = await createWorld();
  w.journeys.set('gid://shopify/Order/30', ready());
  const rung = order(30, 30);
  await w.webhook(rung);
  w.shopifyOrders.push(rung, order(31, 20, { source_name: 'shop_app' }), order(32, 10));
  const report = await w.admin('/admin/orders-check?hours=24');
  assert.match(report, /3 Shopify orders in the last 24 hours\. By source_name: web 2, shop_app \(skipped\) 1/);
  assert.match(report, /#30 .*\n {4}-> rang · meta \/ paid-social · customer_journey/);
  assert.match(report, /#31 .*source_name=shop_app\n {4}-> skipped/);
  assert.match(report, /#32 .*\n {4}-> MISSED/);
});

test('journey never ready → after 2 days the order leaves the recheck queue', { skip }, async () => {
  const w = await createWorld();
  await w.webhook(order(40, 50 * 60)); // 50 hours old, Shopify never built its journey
  await w.tick();
  const report = await w.admin('/admin/recheck?days=7');
  assert.match(report, /All done/);
  assert.equal(w.row(40).attribution_method, 'journey_unavailable');
  assert.match(w.footer(w.slackPosts[0]), /attribution: journey_unavailable/);
  assert.equal(w.sheet.get('40').attribution, 'journey_unavailable');
  assert.match(await w.admin('/admin/recheck?days=7'), /Re-checked 0 orders/);
});

test('/admin/normalize regroups stored orders and updates the sheet', { skip }, async () => {
  const w = await createWorld();
  const insert = w.db.raw.prepare(`INSERT INTO orders (id, name, created_at, local_date, total_cents, items, source, medium, attribution_method, posted)
    VALUES (?, ?, '2026-11-01T12:00:00Z', '2026-11-01', 4000, '[]', ?, ?, 'customer_journey', 1)`);
  insert.run('50', '#50', 'facebook', 'paid');
  insert.run('51', '#51', 'fb', 'SFL-TOF_ACQ_Testing-ABO');
  insert.run('52', '#52', 'Klaviyo', 'email');
  insert.run('53', '#53', 'meta', 'paid-social');
  const report = await w.admin('/admin/normalize');
  assert.match(report, /Regrouped 3 orders/);
  assert.deepEqual(['50', '51', '52', '53'].map((id) => `${w.row(id).source} / ${w.row(id).medium}`),
    ['meta / paid-social', 'meta / paid-social', 'klaviyo / email', 'meta / paid-social']);
  assert.equal(w.sheet.get('51').source, 'meta');
  assert.equal(w.sheet.size, 3, 'only changed rows are re-sent');
  assert.match(await w.admin('/admin/normalize'), /Regrouped 0 orders/);
});
