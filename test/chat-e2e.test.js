import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createWorld, sqliteAvailable } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

const SIGNING = 'slack-signing-secret';
const BELL = 'UBELL';
let eventNo = 0;

async function event(w, ev, { retry = false, eventId = `Ev${++eventNo}`, type = 'event_callback', challenge } = {}) {
  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(type === 'url_verification' ? { type, challenge } : { type, event_id: eventId, authorizations: [{ user_id: BELL }], event: ev });
  const sig = `v0=${crypto.createHmac('sha256', SIGNING).update(`v0:${ts}:${body}`).digest('hex')}`;
  const { default: worker } = await import('../src/index.js');
  const waits = [];
  const res = await worker.fetch(new Request('https://bell/slack/events', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig, ...(retry ? { 'x-slack-retry-num': '1' } : {}) },
  }), w.env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return { status: res.status, body: await res.text() };
}

// Fake Claude: answers with a fixed text, or runs one tool first.
function claudeSays(w, answer, tool = null) {
  w.anthropic.reply = () => {
    const turn = w.anthropic.requests.length;
    const useTool = tool && !w.anthropic.requests.at(-1).body.messages.at(-1).content.some?.((c) => c.type === 'tool_result');
    const msg = useTool
      ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `tu_${turn}`, name: tool.name, input: tool.input }] }
      : { stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] };
    return new Response(JSON.stringify({ id: `msg_${turn}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 }, ...msg }),
      { headers: { 'content-type': 'application/json' } });
  };
}

async function chatWorld() {
  const w = await createWorld();
  Object.assign(w.env, { SLACK_SIGNING_SECRET: SIGNING, SLACK_COMMAND_USERS: 'U1', ANTHROPIC_API_KEY: 'sk-test' });
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24', cents: 4674 });
  return w;
}
const calls = (w, method) => w.slackCalls.filter((c) => c.method === method);

test("Slack's URL check gets its challenge back; unsigned events are refused", async () => {
  const w = await chatWorld();
  assert.deepEqual(await event(w, null, { type: 'url_verification', challenge: 'abc123' }), { status: 200, body: '{"challenge":"abc123"}' });
  const { default: worker } = await import('../src/index.js');
  const res = await worker.fetch(new Request('https://bell/slack/events', { method: 'POST', body: '{}' }), w.env, { waitUntil() {} });
  assert.equal(res.status, 401);
});

test('an @mention gets 👀, a placeholder in a thread, then the answer in its place', { skip }, async () => {
  const w = await chatWorld();
  claudeSays(w, 'Meta brought one order last week.');
  const r = await event(w, { type: 'app_mention', user: 'U1', channel: 'C9', ts: '100.1', text: `<@${BELL}> how did Meta do?` });
  assert.equal(r.status, 200);
  assert.equal(calls(w, 'reactions.add')[0].name, 'eyes');
  const placeholder = w.slackPosts[0];
  assert.deepEqual([placeholder.channel, placeholder.thread_ts, placeholder.text], ['C9', '100.1', ':hourglass_flowing_sand: Looking into it…']);
  assert.equal(w.anthropic.requests.length, 0, 'nothing runs during the Slack request');

  await w.tick();
  assert.match(w.anthropic.requests[0].body.messages.at(-1).content, /Question: how did Meta do\?$/, 'mention stripped');
  assert.equal(w.slackPosts.length, 1, 'the placeholder is edited, not a second post');
  assert.equal(placeholder.blocks[0].text.text, 'Meta brought one order last week.');
  assert.equal(calls(w, 'reactions.remove')[0].name, 'eyes');
  await w.tick();
  assert.equal(w.anthropic.requests.length, 1, 'answered once');
});

test('a plain reply in the thread continues the conversation, with the thread as context', { skip }, async () => {
  const w = await chatWorld();
  claudeSays(w, 'Meta brought one order last week.');
  await event(w, { type: 'app_mention', user: 'U1', channel: 'C9', ts: '900.1', text: `<@${BELL}> how did Meta do?` });
  await w.tick();
  w.slackThreads['C9:900.1'] = [
    { ts: '900.1', user: 'U1', text: `<@${BELL}> how did Meta do?` },
    { ts: '2000.3', user: 'U1', thread_ts: '900.1', text: 'and the week before?' },
  ];
  claudeSays(w, 'The week before, none.');
  await event(w, { type: 'message', channel_type: 'channel', user: 'U1', channel: 'C9', ts: '2000.3', thread_ts: '900.1', text: 'and the week before?' });
  assert.equal(w.slackPosts.at(-1).thread_ts, '900.1');
  await w.tick();
  const msgs = w.anthropic.requests.at(-1).body.messages;
  assert.deepEqual(msgs.slice(0, 2), [{ role: 'user', content: 'how did Meta do?' }, { role: 'assistant', content: 'Meta brought one order last week.' }]);
  assert.match(msgs[2].content, /Question: and the week before\?$/);
  assert.equal(w.slackPosts.at(-1).blocks[0].text.text, 'The week before, none.');
});

test('channel chatter the bell is not part of is ignored', { skip }, async () => {
  const w = await chatWorld();
  await event(w, { type: 'message', channel_type: 'channel', user: 'U1', channel: 'C9', ts: '200.1', text: 'lunch?' });
  await event(w, { type: 'message', channel_type: 'channel', user: 'U1', channel: 'C9', ts: '200.3', thread_ts: '200.1', text: 'sure' });
  await event(w, { type: 'message', channel_type: 'channel', user: BELL, bot_id: 'B1', channel: 'C9', ts: '200.4', text: 'New online order' });
  await event(w, { type: 'message', subtype: 'message_changed', channel_type: 'im', channel: 'D1', ts: '200.5' });
  assert.equal(w.slackPosts.length, 0);
  await w.tick();
  assert.equal(w.anthropic.requests.length, 0);
});

test('a direct message is answered in the DM itself', { skip }, async () => {
  const w = await chatWorld();
  claudeSays(w, 'Hi! Ask me about orders, spend or emails.');
  await event(w, { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', ts: '300.1', text: 'hello' });
  assert.equal(w.slackPosts[0].thread_ts, undefined);
  await w.tick();
  assert.equal(w.slackPosts[0].blocks[0].text.text, 'Hi! Ask me about orders, spend or emails.');
});

test('people not on the list get a private note, and nothing is queued', { skip }, async () => {
  const w = await chatWorld();
  await event(w, { type: 'app_mention', user: 'U999', channel: 'C9', ts: '400.1', text: `<@${BELL}> revenue?` });
  assert.match(calls(w, 'chat.postEphemeral')[0].text, /only chat with people on the Order Bell list/);
  assert.equal(w.slackPosts.length, 0);
  await w.tick();
  assert.equal(w.anthropic.requests.length, 0);
});

test('Slack retries and duplicate deliveries are answered once', { skip }, async () => {
  const w = await chatWorld();
  claudeSays(w, 'Once.');
  const ev = { type: 'app_mention', user: 'U1', channel: 'C9', ts: '500.1', text: `<@${BELL}> hi` };
  await event(w, ev, { eventId: 'EvSame' });
  await event(w, ev, { eventId: 'EvSame' });
  await event(w, ev, { eventId: 'EvOther', retry: true });
  await w.tick();
  assert.equal(w.anthropic.requests.length, 1);
  assert.equal(w.slackPosts.length, 1);
});

test('in chat it can update the business brief when asked', { skip }, async () => {
  const w = await chatWorld();
  claudeSays(w, 'Added to the brief.', { name: 'update_business_brief', input: { action: 'add', text: 'Break-even ROAS is 1.8x.' } });
  await event(w, { type: 'app_mention', user: 'U1', channel: 'C9', ts: '600.1', text: `<@${BELL}> add to the brief that break-even ROAS is 1.8x` });
  await w.tick();
  assert.deepEqual(w.anthropic.requests[0].body.tools.map((t) => t.name), ['query_data', 'get_weekly_digest', 'update_business_brief', 'run_check']);
  assert.equal(w.db.raw.prepare("SELECT value FROM meta WHERE key = 'business_brief'").get().value, 'Break-even ROAS is 1.8x.');
  assert.equal(w.slackPosts[0].blocks[0].text.text, 'Added to the brief.');
});

test('/bell ask keeps its read-only tools', { skip }, async () => {
  const { answerQuestion } = await import('../src/ask.js');
  const w = await chatWorld();
  claudeSays(w, 'Fine.');
  await answerQuestion(w.env, 'anything');
  assert.deepEqual(w.anthropic.requests[0].body.tools.map((t) => t.name), ['query_data', 'get_weekly_digest']);
});
