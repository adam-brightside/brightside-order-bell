import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createWorld, sqliteAvailable } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY_JSON = JSON.stringify({ type: 'service_account', client_email: 'bell@otb.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });

// Search Console: the same rows every day, by dimension. GA4: channel rows and organic landing pages.
function seoWorld(w, { gsc = {}, ga4 = {} } = {}) {
  Object.assign(w.env, { GOOGLE_SERVICE_ACCOUNT_JSON: KEY_JSON, GSC_SITE_URL: 'sc-domain:drinkbrightside.com', GA4_PROPERTY_ID: '123456789', BRAND_TERMS: 'brightside,otb' });
  w.google.gsc = (b) => {
    const dim = b.dimensions[0] || 'total';
    const f = gsc[dim];
    return typeof f === 'function' ? f(b) : f || [];
  };
  w.google.ga4 = (b) => (b.dimensionFilter ? ga4.pages || [] : ga4.channels || []);
}
const q = (key, clicks, impressions, position) => ({ keys: [key], clicks, impressions, ctr: clicks / impressions, position });
const ga = (dims, mets) => ({ dimensionValues: dims.map((value) => ({ value })), metricValues: mets.map((value) => ({ value: String(value) })) });

test('Google sign-in: a signed service-account JWT with read-only scopes', { skip }, async () => {
  const w = await createWorld();
  seoWorld(w);
  const { googleToken } = await import('../src/google.js');
  assert.equal(await googleToken(w.env), 'g-token');
  const [h, c, sig] = w.google.requests[0].assertion.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.iss, 'bell@otb.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(sig, 'base64url')), 'signature verifies');
});

test('/bell seo: service account, visible properties, test queries; seosync loads days in the background', { skip }, async () => {
  const w = await createWorld();
  seoWorld(w, {
    gsc: { total: [{ keys: [], clicks: 30, impressions: 1000, position: 12.5 }], query: [q('brightside drinks', 10, 50, 1.2), q('zero sugar soda', 2, 400, 11.6)], page: [q('https://drinkbrightside.com/products/guava?x=1', 8, 300, 6)] },
    ga4: { channels: [ga(['Organic Search'], [40, 30, 2400, 2, 46.74]), ga(['Paid Social'], [200, 60, 3000, 1, 0])], pages: [ga(['/products/guava?x=1'], [20, 15, 1, 46.74]), ga(['/products/guava'], [5, 3, 0, 0])] },
  });
  const check = await w.admin('/admin/seo-check');
  assert.match(check, /Service account: bell@otb\.iam\.gserviceaccount\.com/);
  assert.match(check, /Search Console properties it can see: sc-domain:drinkbrightside\.com \(siteRestrictedUser\)/);
  assert.match(check, /Search Console sc-domain:drinkbrightside\.com, \S+: OK — top searches "brightside drinks" 10 clicks/);
  assert.match(check, /GA4 property 123456789, \S+: OK — Organic Search 40, Paid Social 200/);
  assert.match(await w.admin('/admin/seo-sync?days=6'), /Started loading 6 days/);
  await w.tick();
  assert.match(await w.admin('/admin/seo-check'), /Stored Search Console: 4 days/);
  await w.tick();
  await w.tick();
  const done = await w.admin('/admin/seo-check');
  assert.match(done, /Stored Search Console: 6 days/);
  assert.match(done, /Stored GA4: 6 days/);
  assert.match(done, /Last load \(\S+ to \S+\) finished/);
  const row = w.db.raw.prepare('SELECT * FROM search_pages LIMIT 1').get();
  assert.equal(row.page, '/products/guava');
  const page = w.db.raw.prepare('SELECT * FROM ga4_organic_pages LIMIT 1').get();
  assert.deepEqual([page.page, page.sessions, page.revenue_cents], ['/products/guava', 25, 4674], 'query strings merged');
  const gscReq = w.google.requests.find((r) => r.url.includes('searchAnalytics'));
  assert.match(gscReq.url, /sites\/sc-domain%3Adrinkbrightside\.com\/searchAnalytics\/query/);
  assert.equal(gscReq.auth, 'Bearer g-token');
});

test('a Google error keeps the load going next minute and shows in /bell seo', { skip }, async () => {
  const w = await createWorld();
  seoWorld(w);
  w.google.gsc = () => ({ error: 'User does not have sufficient permission for site', status: 403 });
  await w.admin('/admin/seo-sync?days=3');
  await w.tick();
  assert.match(await w.admin('/admin/seo-check'), /Last attempt: Search Console \S+: Google 403: User does not have sufficient permission/);
});

test('digest: Google search section, brand split, page-one opportunities, GA4 engagement', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST', ANTHROPIC_API_KEY: 'sk-test' });
  seoWorld(w);
  const { ensureSeoSchema } = await import('../src/seo.js');
  await ensureSeoSchema(w.env);
  const db = w.db.raw;
  for (let i = 0; i < 28; i++) {
    const d = new Date(Date.UTC(2026, 10, 2 + i)).toISOString().slice(0, 10); // Nov 2–29
    const lastWeek = d >= '2026-11-23';
    db.prepare("INSERT INTO seo_synced VALUES (?, 'gsc', 'x'), (?, 'ga4', 'x')").run(d, d);
    db.prepare('INSERT INTO search_daily VALUES (?, ?, ?, ?)').run(d, lastWeek ? 20 : 10, 1000, lastWeek ? 10 : 12);
    db.prepare('INSERT INTO search_queries VALUES (?, ?, ?, ?, ?)').run(d, 'on the brightside', lastWeek ? 10 : 6, 40, 1.1);
    db.prepare('INSERT INTO search_queries VALUES (?, ?, ?, ?, ?)').run(d, 'zero sugar soda', 1, 60, 9.5);
    db.prepare('INSERT INTO search_pages VALUES (?, ?, ?, ?, ?)').run(d, '/products/guava', lastWeek ? 5 : 3, 200, 7);
    db.prepare('INSERT INTO ga4_channels VALUES (?, ?, ?, ?, ?, ?, ?)').run(d, 'Organic Search', lastWeek ? 30 : 20, lastWeek ? 21 : 10, 1800, 1, 2000);
    db.prepare('INSERT INTO ga4_channels VALUES (?, ?, ?, ?, ?, ?, ?)').run(d, 'Paid Social', 100, 30, 1500, 0, 0);
  }
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, new Date('2026-11-30T13:00:00Z'));
  const text = w.slackPosts.at(-1).blocks.map((b) => b.text?.text || '').join('\n');
  assert.match(text, /\*Google search\* \(Search Console\): 140 clicks \(\+100% vs 70\) · 7000 impressions \(flat\) · CTR 2\.0% · avg position 10 \(was 12\)/);
  assert.match(text, /• Brand searches 70 clicks \(week before 42\) · other searches 7 \(week before 7\)/);
  assert.match(text, /Near page one \(4 weeks\): "zero sugar soda" 1680 views, pos 9\.5, 28 clicks/);
  assert.match(text, /\*GA4:\* organic search 210 sessions \(\+50%\), 70\.0% engaged · site engagement rate 39\.2%/);
  assert.match(text, /SEO: "zero sugar soda" was seen 1680 times in Google in 4 weeks at position 9\.5 but clicked 28 times/);
  const facts = JSON.parse(w.anthropic.requests.at(-1).body.messages[0].content);
  assert.equal(facts.search_google.top_pages[0].page, '/products/guava');
  assert.equal(facts.ga4.channels[0].channel, 'Paid Social');
});

test('the analyst can query the Google tables', async () => {
  const { checkSql } = await import('../src/ask.js');
  assert.ok(checkSql('SELECT query, SUM(clicks) FROM search_queries GROUP BY query'));
  assert.ok(checkSql("SELECT channel, SUM(sessions) FROM ga4_channels WHERE channel = 'Organic Search'"));
});
