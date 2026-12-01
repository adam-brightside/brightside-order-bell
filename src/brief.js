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

// Applies a change ("set" | "add" | "clear", or none to just read it). Returns { ok, message }.
export async function changeBrief(env, action, rawText) {
  const text = String(rawText || '').trim();
  const current = await getBrief(env);
  let next = current;
  if (action === 'set') next = text;
  else if (action === 'add') next = current ? `${current}\n${text}` : text;
  else if (action === 'clear') next = '';
  else if (action) return { ok: false, message: 'Use: /bell brief | /bell brief set <text> | /bell brief add <text> | /bell brief clear' };
  if ((action === 'set' || action === 'add') && !text) return { ok: false, message: `Nothing to ${action}: write the text after "${action}".` };
  if (next.length > MAX_BRIEF) return { ok: false, message: `The brief can hold ${MAX_BRIEF} characters; that would make it ${next.length}. Shorten it or use "set" to replace it.` };
  if (next !== current) await setBrief(env, next);
  const head = action ? `Brief ${action === 'clear' ? 'cleared' : 'updated'}.` : 'Current business brief:';
  return { ok: true, message: next ? `${head}\n\n${next}` : `${head}\n\n(empty) Add facts the analyst can't see, e.g.\n/bell brief add Gross margin is about 55% on a 12-pack at full price.` };
}

// POST /admin/brief with an optional JSON body { action: "set" | "add" | "clear", text }.
export async function handleBrief(request, env) {
  let body = {};
  try { body = (await request.json()) || {}; } catch { /* no body: just show it */ }
  const r = await changeBrief(env, body.action, body.text);
  return new Response(r.message, { status: r.ok ? 200 : 400 });
}
