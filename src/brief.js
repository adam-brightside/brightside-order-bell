// The business brief: facts the analyst can't see in the data (margins, targets, budget, priorities,
// Amazon/Walmart sales...). Written by the team from Slack (/bell brief), stored in D1, given to the
// weekly analyst and to /bell ask.

const KEY = 'business_brief';
export const MAX_BRIEF = 4000;

export async function getBrief(env) {
  const r = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(KEY).first();
  return r?.value || '';
}

async function setBrief(env, text) {
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(KEY, text).run();
}

// POST /admin/brief with an optional JSON body { action: "set" | "add" | "clear", text }.
export async function handleBrief(request, env) {
  let body = {};
  try { body = (await request.json()) || {}; } catch { /* no body: just show it */ }
  const text = String(body.text || '').trim();
  const current = await getBrief(env);
  let next = current;
  if (body.action === 'set') next = text;
  else if (body.action === 'add') next = current ? `${current}\n${text}` : text;
  else if (body.action === 'clear') next = '';
  else if (body.action) return new Response('Use: /bell brief | /bell brief set <text> | /bell brief add <text> | /bell brief clear', { status: 400 });
  if ((body.action === 'set' || body.action === 'add') && !text) return new Response(`Nothing to ${body.action}: write the text after "${body.action}".`, { status: 400 });
  if (next.length > MAX_BRIEF) return new Response(`The brief can hold ${MAX_BRIEF} characters; that would make it ${next.length}. Shorten it or use "set" to replace it.`, { status: 400 });
  if (next !== current) await setBrief(env, next);
  const head = body.action ? `Brief ${body.action === 'clear' ? 'cleared' : 'updated'}.` : 'Current business brief:';
  return new Response(next ? `${head}\n\n${next}` : `${head}\n\n(empty) Add facts the analyst can't see, e.g.\n/bell brief add Gross margin is about 55% on a 12-pack at full price.`);
}
