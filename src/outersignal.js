// OuterSignal enrichment, received per order from an OuterSignal Playbook webhook (OuterSignal has no
// read API). The Playbook sends only coarse fields (see README); names, emails and addresses are never
// requested, and job titles are reduced to a broad category here and not stored.
// Docs: https://docs.outersignal.com/en/articles/14789880-webhook-integration

export const PROFILE_SCHEMA = `CREATE TABLE IF NOT EXISTS order_profiles (
  order_name    TEXT PRIMARY KEY,   -- e.g. #3551, joins orders.name
  received_at   TEXT,
  age           INTEGER,
  gender        TEXT,
  state         TEXT,
  country       TEXT,
  persona       TEXT,
  occupation    TEXT,               -- broad category derived from the job title
  order_count   INTEGER,            -- customer's lifetime orders when this one was enriched (1 = new customer)
  total_spent_cents INTEGER
)`;

// Broad job categories, checked in order. A title that matches none is "Other"; no title is null.
const OCCUPATIONS = [
  ['Founder / owner', /\b(founder|co-?founder|owner|proprietor|entrepreneur)\b/i],
  ['Executive / management', /\b(ceo|cfo|cto|coo|cmo|cio|chief|president|vp|svp|evp|vice president|director|head of|partner|principal|manager)\b/i],
  ['Healthcare', /\b(nurse|rn|np|physician|doctor|md|dds|dentist|therapist|pharmacist|surgeon|clinical|medical|health)\b/i],
  ['Education', /\b(teacher|professor|educator|lecturer|instructor|principal|tutor|school)\b/i],
  ['Tech / engineering', /\b(engineer|developer|software|data|it|technical|architect|scientist|programmer)\b/i],
  ['Marketing / sales', /\b(marketing|sales|brand|account executive|business development|growth|communications|pr)\b/i],
  ['Finance / legal', /\b(finance|financial|accountant|cpa|analyst|banker|attorney|lawyer|counsel|paralegal|legal)\b/i],
  ['Creative / media', /\b(designer|artist|writer|editor|photographer|producer|creative|actor|musician|content)\b/i],
  ['Student', /\bstudent\b/i],
  ['Retired', /\bretired\b/i],
];
export function occupationOf(title) {
  const t = String(title || '').trim();
  if (!t) return null;
  return (OCCUPATIONS.find(([, re]) => re.test(t)) || ['Other'])[0];
}

const blank = (v) => {
  const s = String(v ?? '').trim();
  return !s || /^\{\{.*\}\}$/.test(s) || ['null', 'undefined', 'unknown', 'n/a'].includes(s.toLowerCase()) ? null : s;
};
const num = (v) => {
  const n = parseFloat(String(blank(v) ?? '').replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : null;
};

async function verifySignature(rawBody, header, secret) {
  const m = /^sha256=([0-9a-f]{64})$/i.exec(String(header || ''));
  if (!m || !secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, rawBody))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const given = m[1].toLowerCase();
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// POST /ingest/outersignal, signed with X-Signature-256: sha256=<hex HMAC of the body, OUTERSIGNAL_WEBHOOK_SECRET>.
// The last few delivery outcomes, kept so /admin/profiles-check can say why nothing is being saved.
// Only the outcome, never the payload (which could hold personal data if the template were changed).
async function logDelivery(env, outcome) {
  try {
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'outersignal_deliveries'").first();
    const log = [{ at: new Date().toISOString(), outcome }, ...JSON.parse(row?.value || '[]')].slice(0, 5);
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('outersignal_deliveries', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(log)).run();
  } catch (e) {
    console.warn('could not log OuterSignal delivery', e.message);
  }
}

export async function handleOuterSignalWebhook(request, env) {
  const raw = await request.arrayBuffer();
  const header = request.headers.get('x-signature-256');
  if (!(await verifySignature(raw, header, env.OUTERSIGNAL_WEBHOOK_SECRET))) {
    await logDelivery(env, !header ? 'rejected: no X-Signature-256 header (is the Signing Secret filled in on the Playbook?)'
      : !/^sha256=[0-9a-f]{64}$/i.test(header) ? 'rejected: X-Signature-256 is not in the sha256=<hex> format'
        : 'rejected: signature does not match (the Playbook and Cloudflare secrets differ)');
    return new Response('Invalid signature', { status: 401 });
  }
  let p;
  try {
    p = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    await logDelivery(env, `rejected: the body is not valid JSON (${raw.byteLength} bytes; check the Payload Template)`);
    return new Response('Body must be JSON', { status: 400 });
  }
  const orderName = blank(p?.order);
  if (!orderName) {
    await logDelivery(env, `ignored: no order number (fields received: ${Object.keys(p || {}).slice(0, 12).join(', ') || 'none'})`);
    return new Response('Ignored: no order number in the payload', { status: 200 });
  }
  const name = orderName.startsWith('#') ? orderName : `#${orderName}`;
  const age = num(p.age);
  const spent = num(p.total_spent);
  await env.DB.prepare(PROFILE_SCHEMA).run();
  await env.DB.prepare(
    `INSERT INTO order_profiles (order_name, received_at, age, gender, state, country, persona, occupation, order_count, total_spent_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(order_name) DO UPDATE SET received_at = excluded.received_at, age = excluded.age, gender = excluded.gender,
       state = excluded.state, country = excluded.country, persona = excluded.persona, occupation = excluded.occupation,
       order_count = excluded.order_count, total_spent_cents = excluded.total_spent_cents`,
  ).bind(
    name, new Date().toISOString(),
    age != null && age >= 13 && age <= 110 ? Math.round(age) : null,
    blank(p.gender)?.toLowerCase() ?? null, blank(p.state), blank(p.country), blank(p.persona),
    occupationOf(blank(p.job_title)), num(p.order_count) != null ? Math.round(num(p.order_count)) : null,
    spent != null ? Math.round(spent * 100) : null,
  ).run();
  await logDelivery(env, `saved ${name}`);
  return new Response(`Saved profile for ${name}.`);
}

const ageBracket = (a) => (a == null ? null : a < 25 ? '18-24' : a < 35 ? '25-34' : a < 45 ? '35-44' : a < 55 ? '45-54' : a < 65 ? '55-64' : '65+');

// "Who bought" facts for the digest: new vs returning (overall and by channel) and the profile mix of
// last week's buyers, from orders joined to their OuterSignal profiles. Aggregates only.
export async function buyerFacts(env, weeks, { money, pct }) {
  await env.DB.prepare(PROFILE_SCHEMA).run();
  const week = async (w) => (await env.DB.prepare(
    `SELECT o.total_cents, o.source, o.medium, p.order_name AS profiled, p.age, p.gender, p.state, p.persona, p.occupation, p.order_count
     FROM orders o LEFT JOIN order_profiles p ON p.order_name = o.name WHERE o.local_date BETWEEN ? AND ?`,
  ).bind(w.start, w.end).all()).results;
  const [last, prior] = await Promise.all([week(weeks.last), week(weeks.prior)]);
  const known = (rows) => rows.filter((r) => r.profiled && r.order_count != null);
  const lastKnown = known(last);
  if (!lastKnown.length) return {};

  const isNew = (r) => r.order_count <= 1;
  const split = (rows) => {
    const n = rows.filter(isNew);
    return { orders: rows.length, newOrders: n.length, newCents: n.reduce((s, r) => s + r.total_cents, 0),
      returningCents: rows.filter((r) => !isNew(r)).reduce((s, r) => s + r.total_cents, 0) };
  };
  const s = split(lastKnown);
  const p = split(known(prior));
  const tally = (rows, key, n = 6) => {
    const m = new Map();
    for (const r of rows) {
      const k = key(r);
      if (k) m.set(k, (m.get(k) || 0) + 1);
    }
    const withValue = [...m.values()].reduce((a, b) => a + b, 0);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([value, orders]) => ({ value, orders, share: pct(orders / withValue) }));
  };
  const byChannel = new Map();
  for (const r of lastKnown) {
    const k = `${r.source} / ${r.medium}`;
    const v = byChannel.get(k) || { orders: 0, newOrders: 0 };
    v.orders++;
    if (isNew(r)) v.newOrders++;
    byChannel.set(k, v);
  }
  const profiled = last.filter((r) => r.profiled);
  return {
    buyers: {
      orders_with_profile: lastKnown.length,
      orders_total: last.length,
      new_customer_orders: s.newOrders,
      new_customer_share: pct(s.newOrders / s.orders),
      prior_week_new_customer_share: p.orders ? pct(p.newOrders / p.orders) : 'n/a',
      new_customer_revenue: money(s.newCents),
      returning_customer_revenue: money(s.returningCents),
      new_customers_by_channel: [...byChannel.entries()].sort((a, b) => b[1].orders - a[1].orders).slice(0, 6)
        .map(([channel, v]) => ({ channel, orders: v.orders, new_customer_orders: v.newOrders, new_share: pct(v.newOrders / v.orders) })),
      age: tally(profiled, (r) => ageBracket(r.age)),
      gender: tally(profiled, (r) => r.gender, 3),
      top_states: tally(profiled, (r) => r.state, 5),
      occupations: tally(profiled, (r) => r.occupation, 5),
      personas: tally(profiled, (r) => r.persona, 5),
    },
  };
}

// Plain-text report for /admin/profiles-check: is the OuterSignal webhook delivering, and do profiles match orders?
export async function profilesCheck(env) {
  await env.DB.prepare(PROFILE_SCHEMA).run();
  const total = await env.DB.prepare(`SELECT COUNT(*) AS n, MAX(received_at) AS latest,
      SUM(age IS NOT NULL) AS age, SUM(gender IS NOT NULL) AS gender, SUM(state IS NOT NULL) AS state,
      SUM(occupation IS NOT NULL) AS occupation, SUM(persona IS NOT NULL) AS persona, SUM(order_count IS NOT NULL) AS order_count
    FROM order_profiles`).first();
  const log = JSON.parse((await env.DB.prepare("SELECT value FROM meta WHERE key = 'outersignal_deliveries'").first())?.value || '[]');
  const recentDeliveries = log.length
    ? ['Last delivery attempts (newest first):', ...log.map((d) => `  ${d.at}  ${d.outcome}`)]
    : ['No delivery attempts have reached the bell at all.'];
  if (!total.n) {
    return [
      'No OuterSignal profiles received yet.',
      env.OUTERSIGNAL_WEBHOOK_SECRET ? 'OUTERSIGNAL_WEBHOOK_SECRET is set.' : 'OUTERSIGNAL_WEBHOOK_SECRET is NOT set: every delivery is being rejected (401).',
      ...recentDeliveries,
      log.length ? '' : 'Check the Playbook is active, its Webhook URL ends in /ingest/outersignal, and it has had an order to send.',
    ].filter(Boolean).join('\n');
  }
  const since = new Date(Date.now() - 86400000).toISOString();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM order_profiles WHERE received_at >= ?').bind(since).first();
  const matched = await env.DB.prepare('SELECT COUNT(*) AS n FROM order_profiles p JOIN orders o ON o.name = p.order_name').first();
  const { results: unmatched } = await env.DB.prepare(
    'SELECT p.order_name FROM order_profiles p LEFT JOIN orders o ON o.name = p.order_name WHERE o.id IS NULL ORDER BY p.received_at DESC LIMIT 5',
  ).all();
  const fill = (k) => `${k} ${Math.round((total[k] / total.n) * 100)}%`;
  return [
    `${total.n} profiles received (${recent.n} in the last 24 hours); latest at ${total.latest}.`,
    `${matched.n} of ${total.n} match an order the bell has.`,
    unmatched.length ? `Not matched (most recent): ${unmatched.map((u) => u.order_name).join(', ')} (orders the bell skipped or never had, or a different order-number format).` : '',
    `Fields filled: ${['order_count', 'age', 'gender', 'state', 'occupation', 'persona'].map(fill).join(', ')}.`,
    ...recentDeliveries,
  ].filter(Boolean).join('\n');
}
