// /bell slash command: runs the admin commands from Slack. Slack signs every request (SLACK_SIGNING_SECRET);
// only member IDs listed in SLACK_COMMAND_USERS may run them. Slack wants an answer within 3 seconds, so the
// bell acknowledges at once and posts the result to the command's response_url, visible only to the caller.
// Docs: https://api.slack.com/interactivity/slash-commands, https://api.slack.com/authentication/verifying-requests-from-slack

const COMMANDS = {
  help: { path: null, about: 'this list' },
  digest: { path: '/admin/digest-now', about: "post last week's digest to the digest channel now" },
  profiles: { path: '/admin/profiles-check', about: 'are OuterSignal profiles arriving?' },
  spend: { path: '/admin/spend-check', about: 'which ad spend and email sources are connected (can take a minute)' },
  orders: { path: '/admin/orders-check', arg: 'hours', about: "Shopify's recent orders and what the bell did with each — `/bell orders 72`" },
  shopify: { path: '/admin/shopify-check', about: 'check the Shopify connection and visit-data lookups' },
  recheck: { path: '/admin/recheck', arg: 'days', about: "re-check orders against Shopify's visit data — `/bell recheck 21`" },
  fixslack: { path: '/admin/fix-slack', arg: 'days', about: 'edit old order posts to match corrected data — `/bell fixslack 21`' },
  normalize: { path: '/admin/normalize', about: 'apply the source grouping to stored orders' },
  refresh: { path: '/admin/refresh', about: 'rebuild the orders canvas' },
  test: { path: '/admin/test', about: 'post a [TEST] order to the orders channel' },
  syncsheet: { path: '/admin/sync-sheet', about: 'resend every order to the Google Sheet' },
};

export function helpText() {
  return ['*/bell commands* (results are visible only to you):',
    ...Object.entries(COMMANDS).map(([name, c]) => `• \`/bell ${name}${c.arg ? ` [${c.arg}]` : ''}\` — ${c.about}`)].join('\n');
}

// Returns null when the request is genuinely from Slack, else the reason it was rejected (logged, never the secret).
async function verifySlack(request, raw, env) {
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
  const [name = 'help', arg] = String(form.get('text') || '').trim().toLowerCase().replace(/[-_]/g, '').split(/\s+/);
  const cmd = COMMANDS[name];
  if (!cmd || !cmd.path) return ephemeral(cmd ? helpText() : `I don't know \`${name}\`.\n${helpText()}`);
  if (arg && !(cmd.arg && /^\d{1,3}$/.test(arg))) return ephemeral(`\`/bell ${name}\` ${cmd.arg ? `takes a number of ${cmd.arg}` : "doesn't take anything after it"}.`);

  const path = `${cmd.path}${cmd.arg && arg ? `?${cmd.arg}=${arg}` : ''}`;
  const responseUrl = form.get('response_url');
  ctx.waitUntil((async () => {
    let text;
    try {
      const res = await runAdmin(path);
      text = (await res.text()).trim() || `(no output, status ${res.status})`;
    } catch (e) {
      text = `ERROR: ${e.message}`;
    }
    await fetch(responseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response_type: 'ephemeral', text: `\`/bell ${name}${arg ? ` ${arg}` : ''}\`\n\`\`\`${text.slice(0, 2900)}\`\`\`` }),
    }).catch((e) => console.error('slash command reply failed', e.message));
  })());
  return ephemeral(`Running \`/bell ${name}${arg ? ` ${arg}` : ''}\`…`);
}
