import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createWorld, sqliteAvailable } from './support/fake-world.js';
import { checkSql } from '../src/ask.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

test('only single read-only SELECTs over the four data tables are allowed', () => {
  assert.match(checkSql("SELECT source, COUNT(*) FROM orders WHERE local_date >= '2026-11-23' GROUP BY source"), /^SELECT \* FROM \(SELECT source/);
  assert.ok(checkSql('WITH w AS (SELECT * FROM orders) SELECT COUNT(*) FROM w JOIN order_profiles p ON p.order_name = w.name'));
  assert.ok(checkSql('select platform, sum(spend_cents) from ad_spend group by platform;'), 'one trailing semicolon is fine');
  for (const [sql, why] of [
    ["SELECT value FROM meta WHERE key = 'shopify_token'", /not available/],
    ['SELECT * FROM slash_queue', /not available/],
    ['SELECT name FROM sqlite_master', /not available/],
    ['DELETE FROM orders', /only SELECT/],
    ['SELECT 1; DROP TABLE orders', /one statement/],
    ["WITH x AS (SELECT 1) UPDATE orders SET name = 'x'", /read-only/],
    ['SELECT * FROM customers', /table "customers" is not available/],
    ['SELECT * FROM "meta"', /not available/],
    ['SELECT * FROM [meta]', /not available/],
    ['SELECT * FROM "orders"', /without quotes/],
    ['SELECT * FROM orders o, meta m', /not available/],
    ['SELECT * FROM orders o, ad_spend s', /use JOIN/],
    ["SELECT * FROM pragma_table_info('meta')", /not available/],
    ['SELECT * FROM orders WHERE id IN (SELECT key FROM meta)', /not available/],
    ['SELECT * FROM (orders), meta', /not available/],
    ['SELECT * FROM orders AS o\n , slash_queue', /not available/],
    ['SELECT * FROM sqlite_schema', /not available/],
  ]) assert.throws(() => checkSql(sql), why, sql);
  assert.ok(checkSql("SELECT COUNT(*) FROM orders WHERE source = 'meta'"), "the word 'meta' as a value is fine");
});

const SIGNING = 'slack-signing-secret';
async function slash(w, text) {
  const ts = Math.floor(Date.now() / 1000);
  const body = new URLSearchParams({ command: '/bell', text, user_id: 'U1', channel_id: 'C1', response_url: 'https://hooks.slack.com/commands/T1/1/abc' }).toString();
  const sig = `v0=${crypto.createHmac('sha256', SIGNING).update(`v0:${ts}:${body}`).digest('hex')}`;
  const { default: worker } = await import('../src/index.js');
  const res = await worker.fetch(new Request('https://bell/slack/command', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig },
  }), w.env, { waitUntil() {} });
  return (await res.json()).text;
}

// Fake Claude: first asks to run a query, then answers with what came back.
function scriptedClaude(w, sql, answer) {
  w.anthropic.reply = () => {
    const turn = w.anthropic.requests.length;
    const msg = turn === 1
      ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_1', name: 'query_data', input: { sql } }] }
      : { stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] };
    return new Response(JSON.stringify({ id: `msg_${turn}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 }, ...msg }),
      { headers: { 'content-type': 'application/json' } });
  };
}

async function askWorld() {
  const w = await createWorld();
  Object.assign(w.env, { SLACK_SIGNING_SECRET: SIGNING, SLACK_COMMAND_USERS: 'U1', ANTHROPIC_API_KEY: 'sk-test' });
  w.insertOrder({ id: 1, createdAt: '2026-11-24T15:00:00Z', localDate: '2026-11-24', cents: 4674 });
  w.insertOrder({ id: 2, createdAt: '2026-11-25T15:00:00Z', localDate: '2026-11-25', cents: 5898 });
  w.insertOrder({ id: 3, createdAt: '2026-11-26T15:00:00Z', localDate: '2026-11-26', cents: 2450, source: 'klaviyo', medium: 'email' });
  w.db.raw.prepare("INSERT INTO meta (key, value) VALUES ('business_brief', 'Target cost per new customer: $40.')").run();
  return w;
}

test('/bell ask: queued, queries the data, answers in plain Slack text', { skip }, async () => {
  const w = await askWorld();
  scriptedClaude(w, "SELECT COUNT(*) AS orders, ROUND(SUM(total_cents) / 100.0, 2) AS revenue FROM orders WHERE source = 'meta'",
    'Meta brought *2 orders* worth $105.72.\n• Against your $40 target, that is worth checking.');
  assert.match(await slash(w, 'ask How did Meta do last week?'), /^Queued `\/bell ask How did Meta do last week\?`/);
  await w.tick();

  const [first, second] = w.anthropic.requests.map((r) => r.body);
  assert.equal(first.model, 'claude-sonnet-5-5');
  assert.deepEqual(first.tools.map((t) => t.name), ['query_data', 'get_weekly_digest']);
  assert.match(first.messages[0].content, /Target cost per new customer: \$40\.\n\nQuestion: How did Meta do last week\?/);
  const toolResult = second.messages.at(-1).content[0];
  assert.equal(toolResult.tool_use_id, 'tu_1');
  assert.deepEqual(JSON.parse(toolResult.content).rows, [{ orders: 2, revenue: 105.72 }]);
  const reply = w.slashReplies.at(-1);
  assert.equal(reply.response_type, 'ephemeral');
  assert.equal(reply.blocks[1].text.text, 'Meta brought *2 orders* worth $105.72.\n• Against your $40 target, that is worth checking.');
  assert.doesNotMatch(JSON.stringify(reply), /Check these/);
});

test('money in query results arrives as dollars, never cents', async () => {
  const { inDollars } = await import('../src/ask.js');
  assert.deepEqual(inDollars({ name: '#1', total_cents: 4674, revenue_cents: 843238, spend: 5, orders: 2 }),
    { name: '#1', total: '$46.74', revenue: '$8,432.38', spend: 5, orders: 2 });
  assert.deepEqual(inDollars({ platform_revenue_cents: null }), { platform_revenue_cents: null }, 'nulls left alone');
  assert.deepEqual(inDollars({ cents: 12 }), { cents: 12 }, 'a bare "cents" column has no name to keep');
});

test('/bell ask flags numbers that no lookup returned', { skip }, async () => {
  const w = await askWorld();
  scriptedClaude(w, "SELECT COUNT(*) AS n FROM orders WHERE source = 'meta'", 'Meta brought 2 orders, about 15% of revenue.');
  await slash(w, 'ask how many Meta orders?');
  await w.tick();
  assert.match(w.slashReplies.at(-1).blocks.at(-1).text.text, /Check these: 15 isn't in the data I looked at/);
});

test('/bell ask: a blocked query is reported back to the analyst, not run', { skip }, async () => {
  const w = await askWorld();
  scriptedClaude(w, "SELECT value FROM meta WHERE key = 'shopify_token'", "I can't see that.");
  await slash(w, 'ask what is the shopify token?');
  await w.tick();
  const toolResult = JSON.parse(w.anthropic.requests[1].body.messages.at(-1).content[0].content);
  assert.match(toolResult.error, /not available/);
  assert.doesNotMatch(JSON.stringify(w.anthropic.requests[1].body), /shopify_token":"|"token"/);
});

test('/bell ask: SQL money comes back formatted, and the analyst is told to write dollars', { skip }, async () => {
  const w = await askWorld();
  scriptedClaude(w, "SELECT SUM(total_cents) AS revenue_cents, COUNT(*) AS orders FROM orders", 'Revenue was $130.22.');
  await slash(w, 'ask total revenue?');
  await w.tick();
  const [first, second] = w.anthropic.requests.map((r) => r.body);
  assert.match(first.system, /never as a number of cents/);
  assert.deepEqual(JSON.parse(second.messages.at(-1).content[0].content).rows, [{ revenue: '$130.22', orders: 3 }]);
  assert.doesNotMatch(JSON.stringify(w.slashReplies.at(-1)), /Check these/);
});
