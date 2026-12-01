// Chat with the bell in Slack: @mentions in channels, direct messages, and replies in threads it has joined.
// Slack's Events API posts each message to /slack/events (signed like slash commands). The bell answers
// Slack at once, reacts with 👀 and posts a "Looking into it…" placeholder in the thread, and the
// every-minute job writes the answer into that placeholder (answers can take longer than a Worker may
// keep running after replying to Slack). Only members in SLACK_COMMAND_USERS get answers.
// Docs: https://api.slack.com/apis/events-api, https://api.slack.com/events/app_mention

import { slackApi } from './slack.js';
import { verifySlack } from './slash.js';
import { answerQuestion } from './ask.js';
import { splitForSlack } from './digest.js';

const PLACEHOLDER = ':hourglass_flowing_sand: Looking into it…';
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS chat_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE, channel TEXT NOT NULL, thread_ts TEXT, msg_ts TEXT NOT NULL,
    user TEXT, bot_user TEXT, text TEXT NOT NULL, reply_ts TEXT, created_at TEXT NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS chat_threads (channel TEXT NOT NULL, thread_ts TEXT NOT NULL, PRIMARY KEY (channel, thread_ts))',
];
const ensure = (env) => Promise.all(SCHEMA.map((s) => env.DB.prepare(s).run()));
const allowedUsers = (env) => String(env.SLACK_COMMAND_USERS || '').split(',').map((s) => s.trim()).filter(Boolean);
const stripMentions = (t) => String(t || '').replace(/<@[A-Z0-9]+>/g, '').trim();
const ok = () => new Response('ok');

// POST /slack/events
export async function handleSlackEvent(request, env, ctx) {
  const raw = await request.text();
  const rejected = await verifySlack(request, raw, env);
  if (rejected) {
    console.warn(`Slack event rejected: ${rejected}`);
    return new Response('Invalid Slack signature', { status: 401 });
  }
  const body = JSON.parse(raw);
  if (body.type === 'url_verification') return new Response(JSON.stringify({ challenge: body.challenge }), { headers: { 'Content-Type': 'application/json' } });
  if (body.type !== 'event_callback' || request.headers.get('x-slack-retry-num')) return ok(); // retries: we already have it

  const ev = body.event || {};
  const botUser = body.authorizations?.[0]?.user_id || '';
  if (ev.bot_id || ev.subtype || !ev.user || ev.user === botUser) return ok(); // the bell's own posts, edits, joins…
  await ensure(env);

  const isDm = ev.channel_type === 'im';
  let wanted = ev.type === 'app_mention' || (ev.type === 'message' && isDm);
  if (!wanted && ev.type === 'message' && ev.thread_ts && !String(ev.text || '').includes(`<@${botUser}>`)) {
    // A plain reply in a thread the bell is part of (a reply that @mentions it arrives as app_mention instead).
    wanted = !!(await env.DB.prepare('SELECT 1 AS x FROM chat_threads WHERE channel = ? AND thread_ts = ?').bind(ev.channel, ev.thread_ts).first());
  }
  const text = stripMentions(ev.text);
  if (!wanted || !text) return ok();

  if (!allowedUsers(env).includes(ev.user)) {
    ctx.waitUntil(slackApi('chat.postEphemeral', {
      channel: ev.channel, user: ev.user, thread_ts: ev.thread_ts,
      text: "Sorry, I can only chat with people on the Order Bell list. Ask Adam to add you.",
    }, env).catch((e) => console.warn('ephemeral reply failed', e.message)));
    return ok();
  }

  // Channels: answer in a thread under the message. DMs: answer inline, unless the DM itself is a thread.
  const threadTs = ev.thread_ts || (isDm ? null : ev.ts);
  const added = await env.DB.prepare(
    `INSERT OR IGNORE INTO chat_jobs (event_id, channel, thread_ts, msg_ts, user, bot_user, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(body.event_id || `${ev.channel}:${ev.ts}`, ev.channel, threadTs, ev.ts, ev.user, botUser, text, new Date().toISOString()).run();
  if (!added.meta.changes) return ok(); // the same message twice (e.g. app_mention and message both delivered)

  ctx.waitUntil((async () => {
    try {
      await slackApi('reactions.add', { channel: ev.channel, timestamp: ev.ts, name: 'eyes' }, env).catch(() => {});
      const p = await slackApi('chat.postMessage', { channel: ev.channel, text: PLACEHOLDER, ...(threadTs ? { thread_ts: threadTs } : {}) }, env);
      await env.DB.prepare('UPDATE chat_jobs SET reply_ts = ? WHERE event_id = ?').bind(p.ts, body.event_id || `${ev.channel}:${ev.ts}`).run();
      if (threadTs) await env.DB.prepare('INSERT OR IGNORE INTO chat_threads (channel, thread_ts) VALUES (?, ?)').bind(ev.channel, threadTs).run();
    } catch (e) {
      console.error('chat acknowledgement failed', e.message);
    }
  })());
  return ok();
}

// Earlier messages of the conversation, oldest first, as [{ role, text }] (at most the last 12).
async function history(env, job) {
  try {
    const r = job.thread_ts
      ? await slackApi('conversations.replies', { channel: job.channel, ts: job.thread_ts, limit: 50 }, env)
      : await slackApi('conversations.history', { channel: job.channel, latest: job.msg_ts, limit: 12 }, env);
    const msgs = (r.messages || [])
      .filter((m) => m.ts !== job.msg_ts && m.ts !== job.reply_ts && m.text && m.text !== PLACEHOLDER && Number(m.ts) < Number(job.msg_ts))
      .sort((a, b) => Number(a.ts) - Number(b.ts))
      .slice(-12);
    return msgs.map((m) => ({ role: m.user === job.bot_user || m.bot_id ? 'assistant' : 'user', text: stripMentions(m.text) }));
  } catch (e) {
    console.warn('could not read the conversation so far', e.message);
    return [];
  }
}

// Every minute: answer queued messages (a couple per run), oldest first, each once.
export async function runChatQueue(env, runAdmin) {
  await ensure(env);
  const { results } = await env.DB.prepare('SELECT * FROM chat_jobs ORDER BY id LIMIT 2').all();
  for (const job of results) {
    const claimed = await env.DB.prepare('DELETE FROM chat_jobs WHERE id = ?').bind(job.id).run();
    if (!claimed.meta.changes) continue;
    let answer;
    if (Date.now() - Date.parse(job.created_at) > 30 * 60000) {
      answer = 'Sorry, I fell behind and this question waited too long. Could you ask again?';
    } else {
      try {
        answer = await answerQuestion(env, job.text, { history: await history(env, job), runAdmin });
      } catch (e) {
        console.error('chat answer failed', e.message);
        answer = `Sorry, I couldn't answer that (${e.message}).`;
      }
    }
    const blocks = splitForSlack(answer).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } }));
    const fallback = answer.slice(0, 3000);
    try {
      if (job.reply_ts) await slackApi('chat.update', { channel: job.channel, ts: job.reply_ts, text: fallback, blocks }, env);
      else await slackApi('chat.postMessage', { channel: job.channel, text: fallback, blocks, ...(job.thread_ts ? { thread_ts: job.thread_ts } : {}) }, env);
      await slackApi('reactions.remove', { channel: job.channel, timestamp: job.msg_ts, name: 'eyes' }, env).catch(() => {});
    } catch (e) {
      console.error('chat reply failed', e.message);
    }
  }
}
