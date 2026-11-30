import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createWorld, sqliteAvailable } from './support/fake-world.js';
import { occupationOf } from '../src/outersignal.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

const SECRET = 'os-signing-secret';
async function send(w, payload, { secret = SECRET, raw } = {}) {
  const body = raw ?? JSON.stringify(payload);
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const { default: worker } = await import('../src/index.js');
  const res = await worker.fetch(new Request('https://bell/ingest/outersignal', { method: 'POST', body, headers: { 'X-Signature-256': `sha256=${sig}` } }), w.env, {});
  return { status: res.status, text: await res.text() };
}
const profile = (name) => w_.db.raw.prepare('SELECT * FROM order_profiles WHERE order_name = ?').get(name);
let w_;

test('job titles become broad categories', () => {
  assert.equal(occupationOf('Co-Founder & CEO'), 'Founder / owner');
  assert.equal(occupationOf('VP, Marketing'), 'Executive / management');
  assert.equal(occupationOf('Registered Nurse (RN)'), 'Healthcare');
  assert.equal(occupationOf('Senior Software Engineer'), 'Tech / engineering');
  assert.equal(occupationOf('Barista'), 'Other');
  assert.equal(occupationOf(''), null);
});

test('the webhook needs a valid signature', { skip }, async () => {
  w_ = await createWorld();
  w_.env.OUTERSIGNAL_WEBHOOK_SECRET = SECRET;
  assert.equal((await send(w_, { order: '#3551' }, { secret: 'wrong' })).status, 401);
  w_.env.OUTERSIGNAL_WEBHOOK_SECRET = '';
  assert.equal((await send(w_, { order: '#3551' })).status, 401, 'no secret configured = closed');
});

test('a profile is stored with coarse fields only, whatever else the payload carries', { skip }, async () => {
  w_ = await createWorld();
  w_.env.OUTERSIGNAL_WEBHOOK_SECRET = SECRET;
  const r = await send(w_, {
    order: '3551', order_count: '1', total_spent: '$97.98', age: '41', gender: 'Female', state: 'CA', country: 'US',
    persona: '{{profile.persona}}', job_title: 'Director of Operations', email: 'someone@example.com', name: 'Some One',
  });
  assert.deepEqual(r, { status: 200, text: 'Saved profile for #3551.' });
  const p = { ...profile('#3551') };
  delete p.received_at;
  assert.deepEqual(p, { order_name: '#3551', age: 41, gender: 'female', state: 'CA', country: 'US', persona: null,
    occupation: 'Executive / management', order_count: 1, total_spent_cents: 9798 });
  const stored = JSON.stringify(w_.db.raw.prepare('SELECT * FROM order_profiles').all());
  assert.ok(!stored.includes('example.com') && !stored.includes('Some One') && !stored.includes('Director'), 'no PII or raw title kept');
});

test('blank and placeholder values are stored as unknown; a later delivery updates the row', { skip }, async () => {
  w_ = await createWorld();
  w_.env.OUTERSIGNAL_WEBHOOK_SECRET = SECRET;
  await send(w_, { order: '#10', age: 'unknown', gender: '', state: '{{profile.state}}', order_count: '2' });
  assert.deepEqual([profile('#10').age, profile('#10').gender, profile('#10').state, profile('#10').order_count], [null, null, null, 2]);
  await send(w_, { order: '#10', age: '67', order_count: '2' });
  assert.equal(profile('#10').age, 67);
  assert.equal((await send(w_, { age: '30' })).text, 'Ignored: no order number in the payload');
  assert.equal((await send(w_, null, { raw: 'not json' })).status, 400);
});

test('digest shows new vs returning by channel and the buyer mix, with coverage', { skip }, async () => {
  const w = await createWorld();
  w_ = w;
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST', OUTERSIGNAL_WEBHOOK_SECRET: SECRET, ANTHROPIC_API_KEY: 'sk-test' });
  const o = (id, day, source, medium) => w.insertOrder({ id, createdAt: `${day}T15:00:00Z`, localDate: day, source, medium });
  o(1, '2026-11-24', 'meta', 'paid-social');
  o(2, '2026-11-25', 'meta', 'paid-social');
  o(3, '2026-11-26', 'klaviyo', 'email');
  o(4, '2026-11-27', '(direct)', '(none)'); // never profiled
  o(5, '2026-11-18', 'meta', 'paid-social'); // week before
  await send(w, { order: '#1', order_count: '1', age: '38', gender: 'female', state: 'CA', job_title: 'Founder' });
  await send(w, { order: '#2', order_count: '1', age: '52', gender: 'female', state: 'NY', job_title: 'Teacher' });
  await send(w, { order: '#3', order_count: '4', age: '44', gender: 'male', state: 'CA', job_title: 'CFO' });
  await send(w, { order: '#5', order_count: '3', age: '60', gender: 'male', state: 'TX' });
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, new Date('2026-11-30T13:00:00Z'));
  const text = w.slackPosts.at(-1).blocks.map((b) => b.text?.text || b.elements?.[0]?.text || '').join('\n');
  assert.match(text, /\*Who bought\* \(OuterSignal profiles for 3 of 4 orders\)/);
  assert.match(text, /\*New customers:\* 2 orders \(66\.7%; week before 0\.0%\) · new \$80\.00 vs returning \$40\.00/);
  assert.match(text, /• meta \/ paid-social: 2 of 2 new \(100\.0%\)/);
  assert.match(text, /• klaviyo \/ email: 0 of 1 new \(0\.0%\)/);
  assert.match(text, /\*Age:\* 35-44 66\.7% · 45-54 33\.3%/);
  assert.match(text, /\*States:\* CA 66\.7% · NY 33\.3%/);
  assert.match(text, /\*Work:\* .*Founder \/ owner 33\.3%/);
  assert.equal(w.anthropic.requests.length, 1);
  const sent = w.anthropic.requests[0].body.messages[0].content;
  assert.match(sent, /"new_customer_share": "66\.7%"/);
  assert.ok(!/#[1-5]\b/.test(sent), 'no order numbers to the analyst');
});

test('without profiles, the digest leaves the section out', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST' });
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24' });
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, new Date('2026-11-30T13:00:00Z'));
  assert.doesNotMatch(w.slackPosts.at(-1).blocks.map((b) => b.text?.text || '').join(), /Who bought/);
});

test('/admin/profiles-check reports deliveries, matches and field fill', { skip }, async () => {
  const w = await createWorld();
  w_ = w;
  assert.match(await w.admin('/admin/profiles-check'), /No OuterSignal profiles received yet\.\nOUTERSIGNAL_WEBHOOK_SECRET is NOT set/);
  w.env.OUTERSIGNAL_WEBHOOK_SECRET = SECRET;
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24' });
  await send(w, { order: '#1', order_count: '1', age: '38', gender: 'female' });
  await send(w, { order: '#999', order_count: '2' });
  const report = await w.admin('/admin/profiles-check');
  assert.match(report, /^2 profiles received \(2 in the last 24 hours\)/);
  assert.match(report, /1 of 2 match an order the bell has\./);
  assert.match(report, /Not matched \(most recent\): #999/);
  assert.match(report, /Fields filled: order_count 100%, age 50%, gender 50%, state 0%/);
});

test('/admin/profiles-check explains rejected deliveries without keeping their contents', { skip }, async () => {
  const w = await createWorld();
  w_ = w;
  w.env.OUTERSIGNAL_WEBHOOK_SECRET = SECRET;
  assert.match(await w.admin('/admin/profiles-check'), /No delivery attempts have reached the bell at all/);
  await send(w, { order: '#1', email: 'someone@example.com' }, { secret: 'not-the-same' });
  const { default: worker } = await import('../src/index.js');
  await worker.fetch(new Request('https://bell/ingest/outersignal', { method: 'POST', body: '{}' }), w.env, {});
  await send(w, { name: 'Some One' });
  const report = await w.admin('/admin/profiles-check');
  assert.match(report, /ignored: no order number \(fields received: name\)\n.*rejected: no X-Signature-256 header[^\n]*\n.*rejected: signature does not match/);
  assert.ok(!report.includes('example.com') && !report.includes('Some One'), 'payload contents are not kept');
});
