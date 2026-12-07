import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable } from './support/fake-world.js';
import { nameKey } from '../src/cantrip.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

test('campaign names match with or without the Klaviyo ID on the end', () => {
  assert.equal(nameKey('Black Friday (01JQ3ABC)'), 'black friday');
  assert.equal(nameKey('  Sold Out 12/6 '), 'sold out 12/6');
  assert.equal(nameKey('Welcome (2)'), 'welcome (2)', 'a short number in brackets is part of the name');
});

async function cantripWorld() {
  const w = await createWorld();
  Object.assign(w.env, { KLAVIYO_API_KEY: 'pk_test' });
  w.klaviyo.ownCampaigns = ['Black Friday', 'Cyber Monday'];
  w.klaviyo.ownFlows = ['Welcome Series'];
  w.insertOrder({ id: 1, createdAt: '2026-12-06T15:00:00Z', localDate: '2026-12-06', source: 'klaviyo', medium: 'campaign', campaign: 'Sold Out 12/6' });
  w.insertOrder({ id: 2, createdAt: '2026-11-28T15:00:00Z', localDate: '2026-11-28', source: 'klaviyo', medium: 'campaign', campaign: 'Black Friday (01JQ3ABC)' });
  w.insertOrder({ id: 3, createdAt: '2026-11-29T15:00:00Z', localDate: '2026-11-29', source: 'klaviyo', medium: 'email', campaign: 'Welcome Series (RkQ9Ab) - Email 2' });
  const { TRAFFIC_SCHEMA } = await import('../src/traffic.js');
  w.db.raw.exec(TRAFFIC_SCHEMA);
  const ins = w.db.raw.prepare('INSERT INTO site_traffic VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('2026-12-06', 'direct', 'klaviyo', 'campaign', 'Sold Out 12/6', 83, 3, 3, 1);
  ins.run('2026-12-06', 'unknown', 'klaviyo', 'campaign', 'Sold Out 12/6', 5, 1, 0, 0);
  ins.run('2026-12-06', 'direct', 'cantrip', 'email', 'Sold Out 12/6', 2, 0, 0, 0); // already relabeled earlier: merged into
  ins.run('2026-11-28', 'direct', 'klaviyo', 'campaign', 'Black Friday', 120, 10, 8, 5);
  return w;
}

test('/bell cantrip: Klaviyo-tagged orders and visits from campaigns not in our Klaviyo become cantrip / email', { skip }, async () => {
  const w = await cantripWorld();
  const reply = await w.admin('/admin/cantrip-email');
  assert.match(reply, /Moved to cantrip \/ email: 1 orders and 1 campaigns' site visits/);
  assert.match(reply, /Campaigns that aren't in our Klaviyo: Sold Out 12\/6/);
  assert.deepEqual([w.row(1).source, w.row(1).medium], ['cantrip', 'email']);
  assert.equal(w.row(2).source, 'klaviyo', 'our campaign, with Klaviyo ID suffix');
  assert.equal(w.row(3).source, 'klaviyo', 'our flow, message name appended');
  const visits = w.db.raw.prepare("SELECT referrer_source, utm_source, sessions, completed_sessions FROM site_traffic WHERE utm_campaign = 'Sold Out 12/6' ORDER BY referrer_source").all();
  assert.deepEqual(visits.map((v) => ({ ...v })), [
    { referrer_source: 'direct', utm_source: 'cantrip', sessions: 85, completed_sessions: 1 },
    { referrer_source: 'unknown', utm_source: 'cantrip', sessions: 5, completed_sessions: 0 },
  ]);
  assert.equal(w.db.raw.prepare("SELECT sessions FROM site_traffic WHERE utm_campaign = 'Black Friday'").get().sessions, 120);
  assert.match(await w.admin('/admin/cantrip-email'), /Moved to cantrip \/ email: 0 orders and 0 campaigns/, 'running it again changes nothing');
});

test('without our campaign list (Klaviyo not connected) nothing is relabeled', { skip }, async () => {
  const w = await cantripWorld();
  delete w.env.KLAVIYO_API_KEY;
  assert.match(await w.admin('/admin/cantrip-email'), /Skipped: our Klaviyo campaign list is not available/);
  assert.equal(w.row(1).source, 'klaviyo');
});

test('the hourly run relabels too', { skip }, async () => {
  const w = await cantripWorld();
  await w.tick('0 * * * *', new Date('2026-12-07T15:00:00Z'));
  assert.equal(w.row(1).source, 'cantrip');
});
