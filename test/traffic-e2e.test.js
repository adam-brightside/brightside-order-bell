import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, sqliteAvailable } from './support/fake-world.js';

const skip = !sqliteAvailable && 'needs Node 22.5+ (node:sqlite)';
beforeEach(() => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; });

async function check(w) {
  const { default: worker } = await import('../src/index.js');
  const res = await worker.fetch(new Request('https://bell/admin/traffic-check', { headers: { 'x-admin-key': 'admin' } }), w.env, { waitUntil() {} });
  return res.text();
}

test('traffic check: reports missing scopes and each query\'s result or error', { skip }, async () => {
  const w = await createWorld();
  w.shopifyql = (q) => (q.includes('referrer_source')
    ? { tableData: null, parseErrors: ['Unknown column referrer_source'] }
    : { tableData: { columns: [{ name: 'sessions', dataType: 'INTEGER', displayName: 'Sessions' }], rows: [{ sessions: 812 }] }, parseErrors: [] });
  const text = await check(w);
  assert.match(text, /read_reports: MISSING/);
  assert.match(text, /read_customers: MISSING/);
  assert.match(text, /sessions: OK — columns sessions\n  \[\{"sessions":812\}\]/);
  assert.match(text, /by_referrer: FAILED — ShopifyQL: Unknown column referrer_source/);
});

test('traffic check: scopes granted, GraphQL errors shown plainly', { skip }, async () => {
  const w = await createWorld();
  w.shopifyScope = 'read_orders,read_reports,read_customers';
  w.shopifyql = () => ({ errors: [{ message: "Field 'shopifyqlQuery' doesn't exist on type 'QueryRoot'" }] });
  const text = await check(w);
  assert.match(text, /read_reports: yes {2}· {2}read_customers: yes/);
  assert.match(text, /funnel: FAILED — Field 'shopifyqlQuery' doesn't exist/);
});
