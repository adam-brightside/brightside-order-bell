// /bell slash command: runs the admin commands from Slack. Slack signs every request (SLACK_SIGNING_SECRET);
// only member IDs listed in SLACK_COMMAND_USERS may run them. Slack wants an answer within 3 seconds, so the
// bell acknowledges at once and posts the result to the command's response_url, visible only to the caller.
// Docs: https://api.slack.com/interactivity/slash-commands, https://api.slack.com/authentication/verifying-requests-from-slack

import { splitForSlack } from './digest.js';

const COMMANDS = {
  help: { path: null, about: 'this list' },
  digest: { path: '/admin/digest-now', slow: true, about: "post last week's digest to the digest channel now (about a minute)" },
  profiles: { path: '/admin/profiles-check', about: 'are OuterSignal profiles arriving?' },
  spend: { path: '/admin/spend-check', slow: true, about: 'which ad spend and email sources are connected (about a minute)' },
  orders: { path: '/admin/orders-check', arg: 'hours', about: "Shopify's recent orders and what the bell did with each — `/bell orders 72`" },
  shopify: { path: '/admin/shopify-check', about: 'check the Shopify connection and visit-data lookups' },
  traffic: { path: '/admin/traffic-check', about: "check Shopify's site-traffic data (sessions, funnel, referrers)" },
  seo: { path: '/admin/seo-check', about: 'check the Google Search Console and GA4 connection' },
  seosync: { path: '/admin/seo-sync', arg: 'days', about: 'load Google search and GA4 history in the background — `/bell seosync 90`' },
  cantrip: { path: '/admin/cantrip-email', about: "file emails from Cantrip's Klaviyo that link here as cantrip / email (runs hourly by itself)" },
  trafficsync: { path: '/admin/traffic-sync', arg: 'days', about: 'load Shopify site traffic for past days in the background — `/bell trafficsync 90`' },
  recheck: { path: '/admin/recheck', arg: 'days', slow: true, about: "re-check orders against Shopify's visit data — `/bell recheck 21`" },
  fixslack: { path: '/admin/fix-slack', arg: 'days', slow: true, about: 'edit old order posts to match corrected data — `/bell fixslack 21`' },
  normalize: { path: '/admin/normalize', about: 'apply the source grouping to stored orders' },
  refresh: { path: '/admin/refresh', about: 'rebuild the orders canvas' },
  test: { path: '/admin/test', about: 'post a [TEST] order to the orders channel' },
  syncsheet: { path: '/admin/sync-sheet', slow: true, about: 'resend every order to the Google Sheet' },
  brief: { path: '/admin/brief', text: 'brief', about: 'show the business brief the analyst uses; `/bell brief set …`, `/bell brief add …`, `/bell brief clear`' },
  ask: { path: '/admin/ask', text: 'question', slow: true, about: 'ask the analyst anything about the data — `/bell ask why did Meta drop last week?`' },
};

// The JSON body sent to a free-text command's admin route.
function textBody(name, rest) {
  if (name === 'brief') {
    const [, action, text = ''] = /^(set|add|clear)\b\s*([\s\S]*)$/i.exec(rest) || [];
    return rest && !action ? null : { action: action?.toLowerCase(), text };
  }
  return { question: rest };
}

export function helpText() {
  return ['*/bell commands* (results are visible only to you):',
    ...Object.entries(COMMANDS).map(([name, c]) => `• \`/bell ${name}${c.arg ? ` [${c.arg}]` : ''}${c.text === 'question' ? ' <question>' : ''}\` — ${c.about}`)].join('\n');
}

// Returns null when the request is genuinely from Slack, else the reason it was rejected (logged, never the secret).
export async function verifySlack(request, raw, env) {
  const ts = request.headers.get('x-slack-request-timestamp');
  const sig = request.headers.get('x-slack-signature') || '';
  if (!env.SLACK_SIGNING_SECRET) return 'SLACK_SIGNING_SECRET is not set';
  if (!ts || !/^v0=[0-9a-f]{64}$/.test(sig)) return 'missing or malformed X-Slack-Signature / timestamp headers';
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return `timestamp is ${Math.round(Date.now() / 1000 - Number(ts))}s off (replayed or clock skew)`; // replayed or stale
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SLACK_SIGNING_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  const expected = `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  let diff = expected.length ^ sig.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0 ? null : 'signature does not match: SLACK_SIGNING_SECRET is not this app\'s Signing Secret';
}

const ephemeral = (text) => new Response(JSON.stringify({ response_type: 'ephemeral', text }), { headers: { 'Content-Type': 'application/json' } });

// runAdmin(path) runs an admin route and returns its Response.
export async function handleSlashCommand(request, env, ctx, runAdmin) {
  const raw = await request.text();
  const rejected = await verifySlack(request, raw, env);
  if (rejected) {
    console.warn(`/bell rejected: ${rejected}`);
    return new Response('Invalid Slack signature', { status: 401 });
  }
  const form = new URLSearchParams(raw);
  const allowed = String(env.SLACK_COMMAND_USERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(form.get('user_id'))) {
    return ephemeral(allowed.length
      ? "Sorry, you're not on the list of people who can run /bell commands."
      : `/bell is not switched on yet: add your Slack member ID (${form.get('user_id')}) to SLACK_COMMAND_USERS.`);
  }
  const input = String(form.get('text') || '').trim();
  const [, word = 'help', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(input);
  const name = word.toLowerCase().replace(/[-_]/g, '') || 'help';
  const arg = rest.trim();
  const cmd = COMMANDS[name];
  if (!cmd || !cmd.path) return ephemeral(cmd ? helpText() : `I don't know \`${name}\`.\n${helpText()}`);
  let body = null;
  if (cmd.text) {
    body = textBody(name, arg);
    if (!body) return ephemeral('Use `/bell brief`, `/bell brief set <text>`, `/bell brief add <text>` or `/bell brief clear`.');
    if (cmd.text === 'question' && !arg) return ephemeral('Ask something after it, e.g. `/bell ask which ads brought new customers last week?`');
  } else if (arg && !(cmd.arg && /^\d{1,3}$/.test(arg))) {
    return ephemeral(`\`/bell ${name}\` ${cmd.arg ? `takes a number of ${cmd.arg}` : "doesn't take anything after it"}.`);
  }

  const path = `${cmd.path}${cmd.arg && arg ? `?${cmd.arg}=${arg}` : ''}`;
  const label = `/bell ${name}${arg ? ` ${arg.length > 80 ? `${arg.slice(0, 77)}…` : arg}` : ''}`;
  const bodyJson = body ? JSON.stringify(body) : null;
  const responseUrl = form.get('response_url');
  // Work that can outlast the ~30 seconds a Worker may keep running after answering Slack goes to a
  // queue the every-minute cron job runs (it has minutes), and replies to the same response_url.
  if (cmd.slow) {
    await ensureQueue(env);
    await env.DB.prepare('INSERT INTO slash_queue (path, label, response_url, created_at, body) VALUES (?, ?, ?, ?, ?)')
      .bind(path, label, responseUrl, new Date().toISOString(), bodyJson).run();
    return ephemeral(`Queued \`${label}\`: the result will appear here within about a minute.`);
  }
  ctx.waitUntil(runAndReply(path, label, responseUrl, runAdmin, bodyJson));
  return ephemeral(`Running \`${label}\`…`);
}

async function runAndReply(path, label, responseUrl, runAdmin, body = null) {
  let text;
  let prose = false; // answers written for people (/bell ask) are shown as normal text, not a code box
  try {
    const res = await runAdmin(path, body);
    prose = res.headers.get('x-bell-format') === 'mrkdwn';
    text = (await res.text()).trim() || `(no output, status ${res.status})`;
  } catch (e) {
    text = `ERROR: ${e.message}`;
  }
  const message = prose
    ? { text: `${label}\n${text}`.slice(0, 3000),
      blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `\`${label}\`` }] },
        ...splitForSlack(text).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } }))] }
    : { text: `\`${label}\`\n\`\`\`${text.slice(0, 2900)}\`\`\`` };
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', ...message }),
  }).catch((e) => console.error('slash command reply failed', e.message));
}

const QUEUE_SCHEMA = `CREATE TABLE IF NOT EXISTS slash_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, label TEXT, response_url TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT
)`;

let queueChecked = false;
async function ensureQueue(env) {
  await env.DB.prepare(QUEUE_SCHEMA).run();
  if (queueChecked) return;
  const { results } = await env.DB.prepare('PRAGMA table_info(slash_queue)').all();
  if (!results.some((c) => c.name === 'body')) await env.DB.prepare('ALTER TABLE slash_queue ADD COLUMN body TEXT').run();
  queueChecked = true;
}

// Every minute: run queued slow commands, oldest first. Each is taken off the queue before it runs, so a
// failure is reported once rather than retried. Slack's response_url lasts 30 minutes; older entries are dropped.
export async function runSlashQueue(env, runAdmin) {
  await ensureQueue(env);
  const { results } = await env.DB.prepare('SELECT * FROM slash_queue ORDER BY id LIMIT 3').all();
  for (const job of results) {
    const claimed = await env.DB.prepare('DELETE FROM slash_queue WHERE id = ?').bind(job.id).run();
    if (!claimed.meta.changes) continue; // another run took it
    if (Date.now() - Date.parse(job.created_at) > 25 * 60000) continue;
    await runAndReply(job.path, job.label, job.response_url, runAdmin, job.body);
  }
}
