import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

async function check(w) {
  const { default: worker } = await import('../src/index.js');
  const res = await worker.fetch(new Request('https://bell/admin/traffic-check', { headers: { 'x-admin-key': 'admin' } }), w.env, { waitUntil() {} });
  return res.text();
}

test('traffic check: reports missing scopes and each query\'s result or error', { skip }, async () => {
  const w = await createWorld();
  w.shopifyql = (q) => (q.includes('referrer_source')
    ? { tableData: null, parseErrors: ['Unknown column referrer_source'] }
    : { tableData: { columns: [{ name: 'sessions', dataType: 'INTEGER', displayName: 'Sessions' }], rows: [{ sessions: 812 }] }, parseErrors: [] });
  const text = await check(w);
  assert.match(text, /read_reports: MISSING/);
  assert.match(text, /read_customers: MISSING/);
  assert.match(text, /sessions: OK — columns sessions\n  \[\{"sessions":812\}\]/);
  assert.match(text, /by_referrer: FAILED — ShopifyQL: Unknown column referrer_source/);
});

test('traffic check: scopes granted, GraphQL errors shown plainly', { skip }, async () => {
  const w = await createWorld();
  w.shopifyScope = 'read_orders,read_reports,read_customers';
  w.shopifyql = () => ({ errors: [{ message: "Field 'shopifyqlQuery' doesn't exist on type 'QueryRoot'" }] });
  const text = await check(w);
  assert.match(text, /read_reports: yes {2}· {2}read_customers: yes/);
  assert.match(text, /funnel: FAILED — Field 'shopifyqlQuery' doesn't exist/);
});

// Fake ShopifyQL sessions by source for one day: last week's days get `last`, the week before's get `prior`.
function trafficWorld(w, { last, prior }) {
  w.shopifyScope = 'read_orders,read_reports,read_customers';
  w.shopifyqlSeen = [];
  w.shopifyql = (q) => {
    w.shopifyqlSeen.push(q);
    const day = /SINCE (\d{4}-\d{2}-\d{2}) UNTIL (\d{4}-\d{2}-\d{2})/.exec(q);
    const rows = !day ? [] : day[1] >= '2026-11-23' ? last : day[1] >= '2026-11-16' ? prior : [];
    return { tableData: { columns: [], rows }, parseErrors: [] };
  };
}
const row = (ref, src, med, camp, s, c, ch, done) => ({ referrer_source: ref, utm_source: src, utm_medium: med, utm_campaign: camp,
  sessions: String(s), sessions_with_cart_additions: String(c), sessions_that_reached_checkout: String(ch), sessions_that_completed_checkout: String(done) });

test('traffic sync: one ShopifyQL query per day, rows replaced, letter-case duplicates merged', { skip }, async () => {
  const w = await createWorld();
  trafficWorld(w, { last: [row('social', 'facebook', 'paid', 'bfcm', 50, 5, 3, 1), row('social', 'Facebook', 'Paid', 'bfcm', 10, 1, 1, 1), row('direct', null, null, null, 40, 4, 2, 2)], prior: [] });
  const { syncTraffic } = await import('../src/traffic.js');
  assert.deepEqual(await syncTraffic(w.env, '2026-11-23', '2026-11-24'), { days: 2, rows: 4, skipped: 0 });
  assert.deepEqual(await syncTraffic(w.env, '2026-11-23', '2026-11-23'), { days: 1, rows: 2, skipped: 0 }, 're-sync replaces the day');
  assert.match(w.shopifyqlSeen[0], /FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_reached_checkout, sessions_that_completed_checkout GROUP BY referrer_source, utm_source, utm_medium, utm_campaign SINCE 2026-11-23 UNTIL 2026-11-23/);
  const rows = w.db.raw.prepare("SELECT * FROM site_traffic WHERE date = '2026-11-23' ORDER BY sessions DESC").all();
  assert.deepEqual(rows.map((r) => [r.referrer_source, r.utm_source, r.utm_medium, r.utm_campaign, r.sessions, r.completed_sessions]),
    [['social', 'facebook', 'paid', 'bfcm', 60, 2], ['direct', '', '', '', 40, 2]]);
});

test('digest: site visits, the whole funnel, and visits by source with conversion', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST', ANTHROPIC_API_KEY: 'sk-test' });
  // 7 days each: last week 100 + 50 visits/day, week before 80/day
  trafficWorld(w, {
    last: [row('social', 'facebook', 'paid', 'bfcm', 100, 6, 4, 1), row('direct', null, null, null, 50, 4, 3, 2)],
    prior: [row('social', 'facebook', 'paid', 'bfcm', 80, 4, 2, 1)],
  });
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, new Date('2026-11-30T13:00:00Z'));
  const text = w.slackPosts.at(-1).blocks.map((b) => b.text?.text || '').join('\n');
  assert.match(text, /\*Site visits\* \(Shopify sessions\): 1050 \(\+88% vs 560\)/);
  assert.match(text, /• Visits 1050 → added to cart 70 \(6\.7%\) → checkout 49 \(70\.0%\) → bought 21 \(42\.9%\) · overall 2\.0%/);
  assert.match(text, /• facebook \/ paid: 700 visits \(\+25%\) · 7 bought \(1\.0%\)/);
  assert.match(text, /• direct \(untagged\): 350 visits \(new\) · 14 bought \(4\.0%\)/);
  const facts = JSON.parse(w.anthropic.requests.at(-1).body.messages[0].content);
  assert.equal(facts.site_traffic.top_campaigns_by_visits[0].campaign, 'bfcm');
  assert.equal(facts.site_traffic.prior_week.sessions, 560);
});

test('digest without read_reports: no traffic section and no error note', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST' });
  w.shopifyql = () => ({ errors: [{ message: 'Access denied for shopifyqlQuery field. Required access: `read_reports` access scope.' }] });
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, new Date('2026-11-30T13:00:00Z'));
  const text = JSON.stringify(w.slackPosts.at(-1));
  assert.doesNotMatch(text, /Site visits|site traffic could not/);
});

test('traffic backfill: Shopify rate limits are retried, and a stopped backfill resumes where it left off', { skip }, async () => {
  const w = await createWorld();
  trafficWorld(w, { last: [row('direct', null, null, null, 40, 4, 2, 2)], prior: [row('direct', null, null, null, 30, 3, 1, 1)] });
  const ok = w.shopifyql;
  let calls = 0;
  w.shopifyql = (q) => {
    calls++;
    if (calls === 2) return { errors: [{ message: 'Rate limited. Please retry later.' }] }; // retried, then fine
    if (calls >= 5 && calls <= 8) return { errors: [{ message: 'Rate limited. Please retry later.' }] }; // gives up on day 4
    return ok(q);
  };
  const { syncTraffic } = await import('../src/traffic.js');
  const r = await syncTraffic(w.env, '2026-11-20', '2026-11-25', { skipStored: true });
  assert.deepEqual(r, { days: 3, rows: 3, skipped: 0, stoppedAt: '2026-11-23', error: 'Rate limited. Please retry later.' });
  const again = await syncTraffic(w.env, '2026-11-20', '2026-11-25', { skipStored: true });
  assert.deepEqual(again, { days: 3, rows: 3, skipped: 3 }, 'the second run fetches only the missing days');
  assert.equal(w.db.raw.prepare('SELECT COUNT(DISTINCT date) AS n FROM site_traffic').get().n, 6);
});

test('trafficsync starts a background backfill that the per-minute cron works through a few days at a time', { skip }, async () => {
  const w = await createWorld();
  trafficWorld(w, { last: [], prior: [] });
  const base = w.shopifyql;
  let limited = 0;
  w.shopifyql = (q) => (limited-- > 0 ? { errors: [{ message: 'Rate limited. Please retry later.' }] } : base(q));
  const reply = await w.admin('/admin/traffic-sync?days=12');
  assert.match(reply, /Started loading 12 days/);
  assert.equal(w.shopifyqlSeen.length, 0, 'nothing fetched by the command itself');
  await w.tick();
  assert.equal(w.shopifyqlSeen.length, 5);
  assert.match(await w.admin('/admin/traffic-check'), /Backfill running: 5 of 12 days loaded/);
  limited = 4; // the next minute is rate-limited throughout: nothing lost, retried later
  await w.tick();
  assert.match(await w.admin('/admin/traffic-check'), /Backfill running: 5 of 12 days loaded .*Last attempt: Rate limited/);
  await w.tick();
  await w.tick();
  assert.match(await w.admin('/admin/traffic-check'), /Last backfill \(\S+ to \S+\) finished/);
  assert.equal(w.db.raw.prepare('SELECT COUNT(DISTINCT date) AS n FROM site_traffic').get().n, 12, 'days with no visits still count as loaded');
});
