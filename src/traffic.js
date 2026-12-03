// Shopify store analytics (sessions and the visitor funnel) through ShopifyQL. Needs the read_reports scope.
// trafficCheck is a read-only probe: it shows which scopes the app has and what Shopify returns for a few
// queries, so the queries the digest will use can be confirmed against the live store before relying on them.
import { getShopifyToken, shopifyGraphql } from './shopify.js';

const QUERY = `query ($q: String!) { shopifyqlQuery(query: $q) { tableData { columns { name dataType displayName } rows } parseErrors } }`;

export const PROBES = {
  sessions: 'FROM sessions SHOW sessions SINCE -7d UNTIL today',
  funnel: 'FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_reached_checkout, sessions_that_completed_checkout SINCE -7d UNTIL today',
  by_referrer: 'FROM sessions SHOW sessions GROUP BY referrer_source SINCE -7d UNTIL today ORDER BY sessions DESC LIMIT 10',
  by_utm: 'FROM sessions SHOW sessions GROUP BY utm_source, utm_medium SINCE -7d UNTIL today ORDER BY sessions DESC LIMIT 10',
};

// { columns, rows } or throws with Shopify's parse/GraphQL errors.
export async function shopifyql(env, q) {
  const j = await shopifyGraphql(env, QUERY, { q });
  if (j.errors) throw new Error((Array.isArray(j.errors) ? j.errors : [j.errors]).map((e) => e.message || JSON.stringify(e)).join('; '));
  const r = j.data?.shopifyqlQuery;
  if (r?.parseErrors?.length) throw new Error(`ShopifyQL: ${r.parseErrors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ')}`);
  return { columns: r?.tableData?.columns || [], rows: r?.tableData?.rows || [] };
}

export async function trafficCheck(env) {
  const lines = [];
  try {
    await getShopifyToken(env, true);
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'shopify_token'").first();
    const scope = row ? JSON.parse(row.value).scope || '' : '';
    const has = (s) => scope.split(',').map((x) => x.trim()).includes(s);
    lines.push(`Shopify scopes: ${scope || '(not reported)'}`);
    lines.push(`read_reports: ${has('read_reports') ? 'yes' : 'MISSING (needed for sessions and the funnel)'}  ·  read_customers: ${has('read_customers') ? 'yes' : 'MISSING (needed for repeat rate by channel)'}`);
  } catch (e) {
    return `Traffic check FAILED getting a Shopify token: ${e.message}`;
  }
  for (const [name, q] of Object.entries(PROBES)) {
    try {
      const { columns, rows } = await shopifyql(env, q);
      lines.push('', `${name}: OK — columns ${columns.map((c) => c.name).join(', ') || '(none)'}`, `  ${JSON.stringify(rows.slice(0, 5)).slice(0, 600)}`);
    } catch (e) {
      lines.push('', `${name}: FAILED — ${e.message.slice(0, 400)}`);
    }
  }
  return lines.join('\n');
}
