import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createWorld, sqliteAvailable } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

const SIGNING = 'slack-signing-secret';
async function slash(w, text, { user = 'U123', secret = SIGNING, ts = Math.floor(Date.now() / 1000) } = {}) {
  const body = new URLSearchParams({ command: '/bell', text, user_id: user, channel_id: 'C1', response_url: 'https://hooks.slack.com/commands/T1/1/abc' }).toString();
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  const { default: worker } = await import('../src/index.js');
  const waits = [];
  const res = await worker.fetch(new Request('https://bell/slack/command', {
    method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig },
  }), w.env, { waitUntil: (p) => waits.push(p) });
  const now = res.status === 200 ? (await res.json()).text : await res.text();
  await Promise.all(waits);
  return { status: res.status, now, later: w.slashReplies.at(-1)?.text };
}
const bellWorld = async () => {
  const w = await createWorld();
  Object.assign(w.env, { SLACK_SIGNING_SECRET: SIGNING, SLACK_COMMAND_USERS: 'U123, U456' });
  return w;
};

test('requests must carry a valid, fresh Slack signature', { skip }, async () => {
  const w = await bellWorld();
  assert.equal((await slash(w, 'help', { secret: 'wrong' })).status, 401);
  assert.equal((await slash(w, 'help', { ts: Math.floor(Date.now() / 1000) - 600 })).status, 401, 'older than 5 minutes');
  w.env.SLACK_SIGNING_SECRET = '';
  assert.equal((await slash(w, 'help')).status, 401, 'no signing secret configured = closed');
});

test('only listed members can run commands; with no list it says how to switch on', { skip }, async () => {
  const w = await bellWorld();
  assert.match((await slash(w, 'digest', { user: 'U999' })).now, /not on the list/);
  w.env.SLACK_COMMAND_USERS = '';
  assert.match((await slash(w, 'digest', { user: 'U999' })).now, /add your Slack member ID \(U999\) to SLACK_COMMAND_USERS/);
  assert.equal(w.slackPosts.length, 0);
});

test('/bell and /bell help list the commands; unknown ones get the list too', { skip }, async () => {
  const w = await bellWorld();
  assert.match((await slash(w, '')).now, /\/bell digest/);
  assert.match((await slash(w, 'help')).now, /\/bell orders \[hours\]/);
  assert.match((await slash(w, 'launch-rockets')).now, /I don't know `launchrockets`/);
  assert.match((await slash(w, 'digest 5')).now, /doesn't take anything after it/);
});

test('a command answers at once, then posts its result only to the caller', { skip }, async () => {
  const w = await bellWorld();
  w.env.DIGEST_CHANNEL_ID = 'CDIGEST';
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24' });
  const r = await slash(w, 'profiles');
  assert.equal(r.now, 'Running `/bell profiles`…');
  assert.match(r.later, /^`\/bell profiles`\n```No OuterSignal profiles received yet\./);
  assert.equal(w.slashReplies.at(-1).response_type, 'ephemeral');
});

test('arguments pass through: /bell orders 72 asks for 72 hours', { skip }, async () => {
  const w = await bellWorld();
  w.shopifyOrders = [];
  assert.match((await slash(w, 'orders 72')).later, /0 Shopify orders in the last 72 hours/);
  assert.match((await slash(w, 'Fix-Slack abc')).now, /takes a number of days/);
});

test('a failing command reports the error instead of going quiet', { skip }, async () => {
  const w = await bellWorld();
  w.env.DIGEST_CHANNEL_ID = '';
  assert.match((await slash(w, 'digest')).now, /^Queued `\/bell digest`/);
  await w.tick();
  assert.match(w.slashReplies.at(-1).text, /DIGEST_CHANNEL_ID is not set/);
});

test('slow commands wait in a queue for the every-minute job, then reply once', { skip }, async () => {
  const w = await bellWorld();
  w.env.DIGEST_CHANNEL_ID = 'CDIGEST';
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24' });
  const r = await slash(w, 'digest');
  assert.equal(r.later, undefined, 'nothing runs during the Slack request');
  assert.equal(w.slackPosts.length, 0);
  await w.tick();
  assert.equal(w.slackPosts.filter((p) => p.channel === 'CDIGEST').length, 1);
  assert.match(w.slashReplies.at(-1).text, /^`\/bell digest`\n```Digest posted for /);
  await w.tick();
  assert.equal(w.slackPosts.filter((p) => p.channel === 'CDIGEST').length, 1, 'not run twice');
  assert.equal(w.slashReplies.length, 1);
});

test('a rejected request logs why, without the secret', { skip }, async () => {
  const w = await bellWorld();
  const logged = [];
  console.warn = (...a) => logged.push(a.join(' '));
  await slash(w, 'help', { secret: 'wrong' });
  assert.match(logged.join('\n'), /\/bell rejected: signature does not match/);
  assert.ok(!logged.join('').includes(SIGNING));
});

test('/bell brief shows, sets, adds to and clears the business brief', { skip }, async () => {
  const w = await bellWorld();
  assert.match((await slash(w, 'brief')).later, /Current business brief:\n\n\(empty\)/);
  assert.match((await slash(w, 'brief set Gross margin is 55% on a 12-pack.')).later, /Brief updated\.\n\nGross margin is 55% on a 12-pack\./);
  assert.match((await slash(w, 'brief add Target CAC: $40.')).later, /Gross margin is 55% on a 12-pack\.\nTarget CAC: \$40\./);
  assert.match((await slash(w, 'Brief')).later, /Current business brief:\n\nGross margin is 55% on a 12-pack\.\nTarget CAC: \$40\./, 'case kept, command name case-insensitive');
  assert.match((await slash(w, 'brief clear')).later, /Brief cleared\.\n\n\(empty\)/);
  assert.match((await slash(w, 'brief please remember this')).now, /Use `\/bell brief`/);
  assert.match((await slash(w, 'brief set')).later, /Nothing to set/);
  assert.match((await slash(w, `brief set ${'x'.repeat(4001)}`)).later, /can hold 4000 characters/);
});

test('/bell ask needs a question', { skip }, async () => {
  const w = await bellWorld();
  assert.match((await slash(w, 'ask')).now, /Ask something after it/);
});
