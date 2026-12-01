import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable } from './support/fake-world.js';
import { platformOf } from '../src/spend.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

const NOW = new Date('2026-11-30T13:00:00Z'); // Mon Nov 30, 8am New York: last week = Nov 23–29

test('which platform a tracked order belongs to', () => {
  assert.equal(platformOf('meta', 'paid-social'), 'meta');
  assert.equal(platformOf('google', 'ad'), 'google');
  assert.equal(platformOf('google', 'organic'), null);
  assert.equal(platformOf('google', 'product_sync'), null, 'free Shopping listings are not paid');
  assert.equal(platformOf('facebook', 'social'), null, 'organic social is not paid');
  assert.equal(platformOf('vibe', 'ctv'), 'vibe');
  assert.equal(platformOf('klaviyo', 'email'), null);
});

test('/ingest/spend needs the key, checks rows and replaces earlier values', { skip }, async () => {
  const w = await createWorld();
  w.env.INGEST_KEY = 'ingest-secret';
  const row = { date: '2026-11-25', campaign_id: '999', campaign_name: 'SFL - PMAX - US', spend: 25, impressions: 1000, clicks: 30 };
  assert.equal((await w.ingest({ platform: 'google', rows: [row] }, 'wrong')).status, 401);
  assert.equal((await w.ingest({ platform: 'google', rows: [{ ...row, date: '11/25/2026' }] })).status, 400);
  assert.equal((await w.ingest({ platform: 'google', rows: [{ ...row, spend: -3 }] })).status, 400);
  assert.deepEqual(await w.ingest({ platform: 'google', rows: [row] }), { status: 200, text: 'Saved 1 google spend rows.' });
  await w.ingest({ platform: 'google', rows: [{ ...row, spend: 27.5 }] }); // Google revised the day
  assert.deepEqual(w.db.raw.prepare('SELECT spend_cents, campaign_name FROM ad_spend').all().map((r) => ({ ...r })),
    [{ spend_cents: 2750, campaign_name: 'SFL - PMAX - US' }]);
});

test('/ingest/spend saves large batches (more rows than one statement can hold)', { skip }, async () => {
  const w = await createWorld();
  w.env.INGEST_KEY = 'k';
  const rows = Array.from({ length: 40 }, (_, i) => ({ date: '2026-11-25', campaign_id: `c${i}`, spend: 1 }));
  assert.equal((await w.ingest({ platform: 'google', rows })).text, 'Saved 40 google spend rows.');
  assert.equal(w.db.raw.prepare('SELECT COUNT(*) AS n FROM ad_spend').get().n, 40);
});

async function marketingWorld() {
  const w = await createWorld();
  Object.assign(w.env, {
    DIGEST_CHANNEL_ID: 'CDIGEST', ANTHROPIC_API_KEY: 'sk-test', INGEST_KEY: 'k',
    META_ACCESS_TOKEN: 'meta-token', META_AD_ACCOUNT_ID: 'act_123',
    KLAVIYO_API_KEY: 'pk_test', KLAVIYO_CONVERSION_METRIC_ID: 'S4BKGy',
  });
  const o = (id, day, cents, source, medium, campaign) => w.insertOrder({ id, createdAt: `${day}T15:00:00Z`, localDate: day, cents, source, medium, campaign });
  o(1, '2026-11-24', 4674, 'meta', 'paid-social', 'meta-sales-broad');
  o(2, '2026-11-25', 4674, 'meta', 'paid-social', 'meta-sales-broad');
  o(3, '2026-11-26', 4674, 'meta', 'paid-social', 'Meta-Sales-Broad'); // matching ignores case
  o(4, '2026-11-26', 5898, 'meta', 'paid-social', '52548135939495'); // agency ads tag the campaign ID
  o(5, '2026-11-27', 2450, 'meta', 'paid-social', 'Old-Campaign'); // matches no spend row
  o(6, '2026-11-27', 4674, 'google', 'ad', 'SFL - PMAX - US');
  o(7, '2026-11-28', 6045, 'klaviyo', 'email', '11/28: BF BOGO Free Offer');
  o(8, '2026-11-29', 9798, '(direct)', '(none)', null);
  o(9, '2026-11-18', 4674, 'meta', 'paid-social', 'meta-sales-broad'); // prior week
  w.meta.rows = [
    { date_start: '2026-11-24', campaign_id: '111', campaign_name: 'meta-sales-broad', spend: '20.00', impressions: '900', clicks: '12' },
    { date_start: '2026-11-25', campaign_id: '111', campaign_name: 'meta-sales-broad', spend: '20.00', impressions: '800', clicks: '10' },
    { date_start: '2026-11-26', campaign_id: '52548135939495', campaign_name: 'SFL-TOF_ACQ_Scaling-CBO', spend: '30.00' },
    { date_start: '2026-11-27', campaign_id: '333', campaign_name: 'Prospecting-Test', spend: '60.00' },
    { date_start: '2026-11-18', campaign_id: '111', campaign_name: 'meta-sales-broad', spend: '50.00' },
  ];
  await w.ingest({ platform: 'google', rows: [{ date: '2026-11-25', campaign_id: '999', campaign_name: 'SFL - PMAX - US', spend: 25 }] });
  w.klaviyo.campaign = [
    { groupings: { campaign_id: 'C1', campaign_message_id: 'M1', send_channel: 'email' },
      statistics: { recipients: 1361, opens_unique: 631, clicks_unique: 17, conversions: 1, conversion_value: 60.45 } },
    { groupings: { campaign_id: 'C2', campaign_message_id: 'M2', send_channel: 'email' },
      statistics: { recipients: 1701, opens_unique: 659, clicks_unique: 6, conversions: 0, conversion_value: 0 } },
  ];
  w.klaviyo.flow = [
    { groupings: { flow_id: 'F1', flow_message_id: 'FM1', send_channel: 'email' },
      statistics: { recipients: 200, opens_unique: 120, clicks_unique: 10, conversions: 2, conversion_value: 70 } },
  ];
  w.klaviyo.names = { C1: '11/28: BF BOGO Free Offer', C2: '11/27: Black Friday: Buy 2, Get 1 Free', F1: 'Welcome Series' };
  return w;
}

const digestText = async (w) => {
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, NOW);
  const post = w.slackPosts.at(-1);
  return post.blocks.map((b) => b.text?.text || b.elements?.[0]?.text || '').join('\n');
};

test('digest shows spend, ROAS per platform and campaign, and MER', { skip }, async () => {
  const w = await marketingWorld();
  const text = await digestText(w);
  assert.match(text, /\*Ad spend:\* \$155\.00 \(\+210% vs \$50\.00\) · \*MER\* \(all online revenue ÷ spend\): 2\.77x \(vs 0\.93x\)/);
  assert.match(text, /• meta: \$130\.00 spend · 5 tracked orders · \$223\.70 · \*ROAS 1\.72x\* \(vs 0\.93x\)/);
  assert.match(text, /• google: \$25\.00 spend · 1 tracked order · \$46\.74 · \*ROAS 1\.87x\*/);
  assert.match(text, /• meta-sales-broad \(meta\): \$40\.00 → 3 orders · \$140\.22 · ROAS 3\.51x/);
  assert.match(text, /• SFL-TOF_ACQ_Scaling-CBO \(meta\): \$30\.00 → 1 order · \$58\.98 · ROAS 1\.97x/, 'matched by campaign ID');
});

test('digest flags opportunities from fixed rules', { skip }, async () => {
  const w = await marketingWorld();
  const text = await digestText(w);
  assert.match(text, /Scale candidate: "meta-sales-broad" \(meta\) returned 3\.51x on \$40\.00 spend, 3 orders/);
  assert.match(text, /No tracked orders: "Prospecting-Test" \(meta\) spent \$60\.00 with 0 bell-attributed orders/);
  assert.match(text, /Tagging gap: 1 paid order carry campaign tags that match no campaign in the spend data \(meta: "Old-Campaign"\)/);
  assert.match(text, /Email that sold: "11\/28: BF BOGO Free Offer" brought 1 tracked order \(\$60\.45\)/);
  assert.match(text, /Low clicks: "11\/27: Black Friday: Buy 2, Get 1 Free" reached 1701 people and 0\.4% clicked/);
});

test('digest shows email campaigns and top flows from Klaviyo', { skip }, async () => {
  const w = await marketingWorld();
  const text = await digestText(w);
  assert.match(text, /• 11\/28: BF BOGO Free Offer: 1361 sent · 46\.4% opened · 1\.2% clicked · 1 tracked order \(\$60\.45\) · Klaviyo credits 1 \(\$60\.45\)/);
  assert.match(text, /• Welcome Series: 200 sent · 5\.0% clicked · Klaviyo credits 2 \(\$70\.00\)/);
  const report = w.klaviyo.requests.find((r) => r.path === 'campaign-values-reports/');
  assert.equal(report.body.data.attributes.conversion_metric_id, 'S4BKGy');
  assert.equal(report.headers.Authorization, 'Klaviyo-API-Key pk_test');
  assert.deepEqual(report.body.data.attributes.timeframe, { start: '2026-11-23T05:00:00.000Z', end: '2026-11-30T05:00:00.000Z' });
});

test('Meta is asked for both weeks, and Claude gets the marketing numbers too', { skip }, async () => {
  const w = await marketingWorld();
  await digestText(w);
  const url = new URL(w.meta.requests[0]);
  assert.match(url.pathname, /\/act_123\/insights$/);
  assert.deepEqual(JSON.parse(url.searchParams.get('time_range')), { since: '2026-11-16', until: '2026-11-29' });
  const sent = JSON.parse(w.anthropic.requests[0].body.messages[0].content);
  assert.equal(sent.paid_media.mer, '2.77x');
  assert.ok(sent.opportunities.length >= 5);
  assert.ok(!JSON.stringify(sent).includes('meta-token'), 'no credentials in the prompt');
});

test('a Meta or Klaviyo failure is noted and the digest still posts', { skip }, async () => {
  const w = await marketingWorld();
  await digestText(w); // stores Meta spend for these weeks
  w.meta.error = 'Error validating access token';
  w.klaviyo.error = 'You do not have permission to perform this action.';
  const text = await digestText(w);
  assert.match(text, /\*Orders:\* 8/);
  assert.match(text, /Meta spend could not be refreshed \(Meta API 400: Error validating access token\)/);
  assert.match(text, /Klaviyo email stats could not be loaded \(Klaviyo 403: You do not have permission/);
  assert.match(text, /\*Ad spend:\* \$155\.00/, 'spend already stored is still used');
  assert.doesNotMatch(text, /Email campaigns last week/);
});

test('streaming TV spend gets a note instead of being judged on clicks', { skip }, async () => {
  const w = await marketingWorld();
  await w.ingest({ platform: 'vibe', rows: [{ date: '2026-11-26', campaign_id: 'v1', campaign_name: 'CTV Holiday', spend: 200 }] });
  const text = await digestText(w);
  assert.match(text, /• vibe: \$200\.00 spend · 0 tracked orders/);
  assert.match(text, /Vibe is streaming TV/);
  assert.doesNotMatch(text, /No tracked orders: "CTV Holiday"/);
});

test('without any spend data the digest says ROAS is not available', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST' });
  const text = await digestText(w);
  assert.match(text, /No ad spend data for these weeks yet/);
  assert.doesNotMatch(text, /\*Ad spend:\*/);
});

test('/admin/spend-check reports each connection', { skip }, async () => {
  const w = await marketingWorld();
  const report = await w.admin('/admin/spend-check');
  assert.match(report, /^Meta: connected, refreshed 5 campaign-days/);
  assert.match(report, /Klaviyo: connected, 2 campaigns and 1 flows/);
  assert.match(report, /INGEST_KEY is set/);
});

test('/admin/spend-check lists tagging gaps only for platforms with spend', { skip }, async () => {
  const w = await createWorld();
  const day = new Date().toISOString().slice(0, 10);
  w.insertOrder({ id: 1, createdAt: new Date().toISOString(), localDate: day, source: 'meta', medium: 'paid-social', campaign: 'X' });
  let report = await w.admin('/admin/spend-check');
  assert.match(report, /meta: no spend data yet, 1 tracked orders/);
  assert.doesNotMatch(report, /tagging gap/);
  w.env.INGEST_KEY = 'k';
  await w.ingest({ platform: 'meta', rows: [{ date: day, campaign_id: '1', campaign_name: 'Y', spend: 5 }] });
  report = await w.admin('/admin/spend-check');
  assert.match(report, /tagging gap: meta orders tagged "X"/);
});

test('/admin/spend-check names the missing setting for each source', { skip }, async () => {
  const w = await createWorld();
  w.env.META_AD_ACCOUNT_ID = '123';
  w.env.VIBE_CLIENT_ID = 'x';
  const report = await w.admin('/admin/spend-check');
  assert.match(report, /^Meta: Meta not connected \(META_ACCESS_TOKEN is missing\)/);
  assert.match(report, /Vibe: Vibe not connected \(VIBE_CLIENT_SECRET is missing\)/);
  assert.match(report, /Klaviyo: Klaviyo not connected \(KLAVIYO_API_KEY and KLAVIYO_CONVERSION_METRIC_ID missing\)/);
});

test('Meta ad detail: per-ad metrics, tracked orders by ad name or ID, and creative flags', { skip }, async () => {
  const w = await marketingWorld();
  w.insertOrder({ id: 70, createdAt: '2026-11-25T15:00:00Z', localDate: '2026-11-25', cents: 5000, source: 'meta', medium: 'paid-social', campaign: 'meta-sales-broad', term: 'saras-jeephook2' });
  w.insertOrder({ id: 71, createdAt: '2026-11-26T15:00:00Z', localDate: '2026-11-26', cents: 5000, source: 'meta', medium: 'paid-social', campaign: 'meta-sales-broad', term: 'SARAS-JEEPHOOK2' });
  w.db.raw.prepare("UPDATE orders SET content = '52548136764495' WHERE id = '4'").run(); // agency tags the ad ID in utm_content
  const ad = (week, id, name, spend, ctr, frequency, clicks, extra = {}) => ({ week, ad_id: id, ad_name: name, adset_name: 'new-customers', campaign_name: 'meta-sales-broad',
    spend: String(spend), impressions: '10000', frequency: String(frequency), inline_link_clicks: String(clicks), ctr: String(ctr), cpc: '1.10', cpm: '12.00', ...extra });
  w.meta.adRows = [
    ad('2026-11-23', 'a1', 'saras-jeephook2', 40, 1.5, 2.1, 30, { actions: [{ action_type: 'omni_purchase', value: '3' }], action_values: [{ action_type: 'omni_purchase', value: '150.00' }] }),
    ad('2026-11-23', '52548136764495', 'Static-Concept_2', 30, 0.9, 3.4, 20),
    ad('2026-11-23', 'a3', 'Olivia_UGC_Video', 80, 1.2, 1.5, 90),
    ad('2026-11-16', '52548136764495', 'Static-Concept_2', 25, 1.6, 2.8, 25),
  ];
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, NOW);
  const text = w.slackPosts.at(-1).blocks.map((b) => b.text?.text || '').join('\n');
  assert.match(text, /• Olivia_UGC_Video: \$80\.00 \(new\) · CTR 1\.20% \(was n\/a\) · CPC \$1\.10 · freq 1\.50 · tracked 0 orders \$0\.00 · Meta 0 purchases \$0\.00/);
  assert.match(text, /• saras-jeephook2: \$40\.00 .* tracked 2 orders \$100\.00 · Meta 3 purchases \$150\.00/, 'matched by ad name, any case');
  assert.match(text, /• Static-Concept_2: \$30\.00 \(\+20%\) · CTR 0\.90% \(was 1\.60%\) .* tracked 1 order \$58\.98/, 'matched by ad ID');
  assert.match(text, /Possible creative fatigue: "Static-Concept_2" is shown 3\.4 times per person and its click-through fell to 0\.90% from 1\.60%/);
  assert.match(text, /Clicks but no tracked orders: "Olivia_UGC_Video" got 90 link clicks for \$80\.00/);
  assert.match(text, /Ad to scale: "saras-jeephook2" returned 2\.50x on \$40\.00, 2 tracked orders/);
  const input = JSON.parse(w.anthropic.requests.at(-1).body.messages[0].content);
  assert.equal(input.meta_ads.length, 3);
  assert.equal(input.meta_ads_covered.ads_with_spend, 3);
});
