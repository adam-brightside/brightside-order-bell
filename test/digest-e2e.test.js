import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
const MONDAY_8AM = new Date('2026-11-30T13:00:00Z'); // Mon Nov 30, 8am New York

// The clock is pinned to that Monday so "last week" is always Nov 23–29, whatever today is.
beforeEach(() => {
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  mock.timers.enable({ apis: ['Date'], now: MONDAY_8AM });
});
afterEach(() => mock.timers.reset());

async function digestWorld() {
  const w = await createWorld();
  Object.assign(w.env, { DIGEST_CHANNEL_ID: 'CDIGEST', ANTHROPIC_API_KEY: 'sk-test' });
  // last week (Nov 23–29): 3 orders; the week before (Nov 16–22): 2 orders
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24', cents: 4674, campaign: 'meta-sales-broad', term: 'saras-jeephook2' });
  w.insertOrder({ id: 2, createdAt: '2026-11-25T15:00:00Z', localDate: '2026-11-25', cents: 4674, campaign: 'meta-sales-broad', term: 'quiet-storm-adam' });
  w.insertOrder({ id: 3, createdAt: '2026-11-27T15:00:00Z', localDate: '2026-11-27', cents: 9798, source: 'klaviyo', medium: 'email', campaign: 'Black Friday' });
  w.insertOrder({ id: 4, createdAt: '2026-11-17T15:00:00Z', localDate: '2026-11-17', cents: 4674, campaign: 'meta-sales-broad', term: 'saras-jeephook2' });
  w.insertOrder({ id: 5, createdAt: '2026-11-18T15:00:00Z', localDate: '2026-11-18', cents: 2450, source: '(direct)', medium: '(none)' });
  return w;
}

test('digest-now posts the numbers, then Claude\'s commentary, to the digest channel', { skip }, async () => {
  const w = await digestWorld();
  const reply = await w.admin('/admin/digest-now');
  assert.match(reply, /AI commentary: included/);
  assert.equal(w.slackPosts.length, 1);
  const post = w.slackPosts[0];
  assert.equal(post.channel, 'CDIGEST');
  const text = post.blocks.map((b) => b.text?.text || '').join('\n');
  assert.ok(text.indexOf('*Orders:*') < text.indexOf('Suggested action'), 'numbers first, commentary after');
  assert.match(text, /\*Orders:\* 3 \(\+50% vs 2\)/);
  assert.match(text, /\*Revenue:\* \$191\.46 \(\+169% vs \$71\.24\)/);
  assert.match(text, /\*Average order:\* \$63\.82/);
  assert.match(text, /meta \/ paid-social: 2 orders \(\+100%\)/);
  assert.match(text, /Black Friday: 1 order \(new\)/);
});

test('only the computed numbers go to the Anthropic API, with the right model', { skip }, async () => {
  const w = await digestWorld();
  await w.admin('/admin/digest-now');
  assert.equal(w.anthropic.requests.length, 1);
  const { body } = w.anthropic.requests[0];
  assert.equal(body.model, 'claude-sonnet-5-5');
  assert.match(body.system, /Never calculate, estimate, round or invent a number/);
  const sent = JSON.stringify(body.messages);
  // Aggregates only: product names appear in the product mix, but no order numbers, order lines or timestamps.
  for (const privateBit of ['#1', '1× Guava Glow', '2026-11-24T15']) assert.ok(!sent.includes(privateBit), `must not send ${privateBit}`);
  assert.match(sent, /Guava Glow \(12 Pack\)/, 'the product mix is included');
  assert.match(sent, /\$191\.46/);
});

test('if the Anthropic API fails, the numbers still post with a note', { skip }, async () => {
  const w = await digestWorld();
  w.anthropic.reply = () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401 });
  const reply = await w.admin('/admin/digest-now');
  assert.match(reply, /AI commentary: FAILED/);
  assert.equal(w.slackPosts.length, 1);
  const blocks = w.slackPosts[0].blocks;
  assert.match(blocks.map((b) => b.text?.text || '').join(), /\*Orders:\* 3/);
  assert.match(blocks.at(-1).elements[0].text, /commentary couldn't be generated/);
});

test('commentary quoting a number that is not in the data gets flagged', { skip }, async () => {
  const w = await digestWorld();
  w.anthropic.reply = '• Revenue jumped 300% thanks to Black Friday.\n• Suggested action: repeat the email.';
  await w.admin('/admin/digest-now');
  assert.match(w.slackPosts[0].blocks.at(-1).elements[0].text, /Check these: 300 is not in the numbers above/);
});

test('the hourly cron sends the digest once, at Monday 8am New York time', { skip }, async () => {
  const w = await digestWorld();
  await w.tick('0 * * * *', new Date('2026-11-30T12:00:00Z')); // 7am
  assert.equal(w.slackPosts.filter((p) => p.channel === 'CDIGEST').length, 0);
  await w.tick('0 * * * *', MONDAY_8AM);
  await w.tick('0 * * * *', MONDAY_8AM); // a repeat run in the same hour
  await w.tick('0 * * * *', new Date('2026-11-30T14:00:00Z')); // 9am
  assert.equal(w.slackPosts.filter((p) => p.channel === 'CDIGEST').length, 1);
});

test('no digest without DIGEST_CHANNEL_ID; digest-now says what to set', { skip }, async () => {
  const w = await digestWorld();
  delete w.env.DIGEST_CHANNEL_ID;
  await w.tick('0 * * * *', MONDAY_8AM);
  assert.equal(w.slackPosts.length, 0);
  assert.match(await w.admin('/admin/digest-now'), /DIGEST_CHANNEL_ID is not set/);
});

test('no-orders alert: once per quiet spell, waking hours only, resets on a new order', { skip }, async () => {
  const w = await createWorld();
  w.env.DIGEST_CHANNEL_ID = 'CDIGEST';
  // last order Mon 7am; by Tue 8am that's 16 + 1 = 17 waking hours
  w.insertOrder({ id: 60, createdAt: '2026-11-30T12:00:00Z', localDate: '2026-11-30' });
  await w.tick('* * * * *', new Date('2026-12-01T07:00:00Z')); // Tue 2am: overnight, no alert
  assert.equal(w.slackPosts.length, 0);
  await w.tick('* * * * *', new Date('2026-12-01T13:00:00Z')); // Tue 8am
  assert.equal(w.slackPosts.length, 1);
  assert.match(w.slackPosts[0].text, /No online orders for over 12 hours.*#60/);
  assert.equal(w.slackPosts[0].channel, 'CDIGEST');
  await w.tick('* * * * *', new Date('2026-12-01T18:00:00Z')); // later the same day: no repeat
  assert.equal(w.slackPosts.length, 1);

  w.insertOrder({ id: 61, createdAt: '2026-12-01T19:00:00Z', localDate: '2026-12-01' }); // Tue 2pm
  await w.tick('* * * * *', new Date('2026-12-01T22:00:00Z')); // 3 hours later: fine
  assert.equal(w.slackPosts.length, 1);
  await w.tick('* * * * *', new Date('2026-12-02T20:00:00Z')); // Wed 3pm: 9 + 8 = 17 waking hours
  assert.equal(w.slackPosts.length, 2);
  assert.match(w.slackPosts[1].text, /#61/);
});

test('no-orders limit follows NO_ORDER_ALERT_HOURS', { skip }, async () => {
  const w = await createWorld();
  Object.assign(w.env, { NO_ORDER_ALERT_HOURS: '4', ALERT_CHANNEL_ID: 'CALERTS' });
  w.insertOrder({ id: 62, createdAt: '2026-11-30T14:00:00Z', localDate: '2026-11-30' }); // Mon 9am
  await w.tick('* * * * *', new Date('2026-11-30T18:00:00Z')); // 4 hours: not over
  assert.equal(w.slackPosts.length, 0);
  await w.tick('* * * * *', new Date('2026-11-30T18:05:00Z'));
  assert.equal(w.slackPosts.length, 1);
});

test('attribution alert: over 60% of the last 10 weak, at most once a day', { skip }, async () => {
  const w = await createWorld();
  w.env.DIGEST_CHANNEL_ID = 'CDIGEST';
  const add = (id, source, method = 'customer_journey') =>
    w.insertOrder({ id, createdAt: `2026-11-30T1${id % 10}:00:00Z`, localDate: '2026-11-30', source, medium: '(none)', method });
  for (let i = 70; i < 74; i++) add(i, 'meta');
  for (let i = 74; i < 79; i++) add(i, '(direct)');
  add(79, '(unknown)', 'landing_site'); // posted before visit data was ready
  await w.tick('* * * * *', new Date('2026-11-30T20:00:00Z'));
  assert.equal(w.slackPosts.length, 0, '6 of 10 is not over 60%');

  w.insertOrder({ id: 80, createdAt: '2026-11-30T19:30:00Z', localDate: '2026-11-30', source: '(direct)', medium: '(none)' });
  await w.tick('* * * * *', new Date('2026-11-30T20:05:00Z'));
  assert.equal(w.slackPosts.length, 1);
  assert.match(w.slackPosts[0].text, /7 of the last 10 orders have weak attribution: 6 show "\(direct\)".*1 posted before Shopify's visit data was ready \(#79\)/);
  await w.tick('* * * * *', new Date('2026-11-30T22:00:00Z'));
  assert.equal(w.slackPosts.length, 1, 'once a day');
  await w.tick('* * * * *', new Date('2026-12-01T15:00:00Z')); // next day, still weak
  assert.equal(w.slackPosts.length, 2);
});

test('alerts stay off until a digest or alert channel is set', { skip }, async () => {
  const w = await createWorld();
  w.insertOrder({ id: 90, createdAt: '2026-11-28T12:00:00Z', localDate: '2026-11-28' });
  await w.tick('* * * * *', new Date('2026-11-30T20:00:00Z'));
  assert.equal(w.slackPosts.length, 0);
  w.env.ALERT_CHANNEL_ID = 'CALERTS';
  await w.tick('* * * * *', new Date('2026-11-30T20:05:00Z'));
  assert.equal(w.slackPosts[0].channel, 'CALERTS');
});

test('the analyst gets a 6-week trend and the four-section brief, at high effort', { skip }, async () => {
  const w = await digestWorld();
  await w.admin('/admin/digest-now');
  const { body } = w.anthropic.requests[0];
  for (const heading of ['*What happened*', "*What's driving it*", '*Recommendations*', '*Watch next week*']) assert.ok(body.system.includes(heading), heading);
  assert.equal(body.output_config.effort, 'high');
  const facts = JSON.parse(body.messages[0].content);
  assert.equal(facts.weeks_in_trend, 6);
  assert.deepEqual(facts.weekly_trend.map((t) => t.week_of), ['Oct 19', 'Oct 26', 'Nov 2', 'Nov 9', 'Nov 16', 'Nov 23']);
  assert.deepEqual(facts.weekly_trend.slice(-2).map((t) => [t.orders, t.revenue, t.ad_spend]),
    [[2, '$71.24', 'no spend data'], [3, '$191.46', 'no spend data']]);
});

test('a long analysis is split across Slack blocks at paragraph breaks', { skip }, async () => {
  const w = await digestWorld();
  const para = (h) => `*${h}*\n${'• a point the team should read. '.repeat(40)}`;
  w.anthropic.reply = ['What happened', "What's driving it", 'Recommendations', 'Watch next week'].map(para).join('\n\n');
  await w.admin('/admin/digest-now');
  const blocks = w.slackPosts[0].blocks;
  const after = blocks.slice(blocks.findIndex((b) => b.type === 'divider') + 1).filter((b) => b.type === 'section');
  assert.ok(after.length >= 2, 'more than one block');
  assert.ok(after.every((b) => b.text.text.length <= 2900));
  assert.equal(after.map((b) => b.text.text).join('\n\n'), w.anthropic.reply.trim(), 'nothing lost or reordered');
});

test('numbered-list markers are not mistaken for figures', async () => {
  const { unverifiedNumbers } = await import('../src/digest.js');
  assert.deepEqual(unverifiedNumbers('1. Pause the ad\n2) Resend the email with 25 clicks', { clicks: 25 }), []);
});

test('the analyst reads the business brief, and numbers quoted from it are not flagged', { skip }, async () => {
  const w = await digestWorld();
  w.db.raw.prepare("INSERT INTO meta (key, value) VALUES ('business_brief', 'Break-even ROAS is 1.8x. We also sell on Amazon.')").run();
  w.anthropic.reply = '*What happened*\nBelow the 1.8x break-even.';
  await w.admin('/admin/digest-now');
  const input = JSON.parse(w.anthropic.requests[0].body.messages[0].content);
  assert.equal(input.business_brief, 'Break-even ROAS is 1.8x. We also sell on Amazon.');
  assert.doesNotMatch(JSON.stringify(w.slackPosts[0].blocks), /Check these/);
});

test("next Monday's analysis gets last week's recommendations to follow up on", { skip }, async () => {
  const w = await digestWorld();
  w.anthropic.reply = "*What happened*\nA week.\n\n*Recommendations*\n• Pause Prospecting-Test.\n• Resend the BOGO email.\n\n*Watch next week*\n• Meta ROAS.";
  const { sendWeeklyDigest } = await import('../src/digest.js');
  await sendWeeklyDigest(w.env, new Date('2026-11-30T13:00:00Z')); // analyses Nov 23–29
  assert.equal(JSON.parse(w.anthropic.requests[0].body.messages[0].content).last_week_recommendations, undefined, 'nothing to follow up yet');
  await sendWeeklyDigest(w.env, new Date('2026-12-07T13:00:00Z')); // analyses Nov 30–Dec 6
  const input = JSON.parse(w.anthropic.requests[1].body.messages[0].content);
  assert.equal(input.last_week_recommendations, '• Pause Prospecting-Test.\n• Resend the BOGO email.');
  assert.match(w.anthropic.requests[1].body.system, /\*Last week's advice\*/);
});
