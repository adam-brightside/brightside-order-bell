import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDigestTime, digestWeeks, change, unverifiedNumbers } from '../src/digest.js';
import { activeMsBetween } from '../src/alerts.js';

const NY = 'America/New_York';
const at = (iso) => new Date(iso);

test('digest fires Monday 8am New York time, in winter and summer', () => {
  assert.equal(isDigestTime(at('2026-11-30T13:00:00Z'), NY), true, 'Mon 8am EST = 13:00 UTC');
  assert.equal(isDigestTime(at('2026-11-30T12:00:00Z'), NY), false, 'Mon 7am EST');
  assert.equal(isDigestTime(at('2026-06-01T12:00:00Z'), NY), true, 'Mon 8am EDT = 12:00 UTC');
  assert.equal(isDigestTime(at('2026-06-01T13:00:00Z'), NY), false, 'Mon 9am EDT');
  assert.equal(isDigestTime(at('2026-12-01T13:00:00Z'), NY), false, 'Tuesday');
});

test('digest fires on the Mondays right after each daylight-saving change', () => {
  assert.equal(isDigestTime(at('2026-11-02T13:00:00Z'), NY), true, 'clocks went back Sun Nov 1');
  assert.equal(isDigestTime(at('2027-03-15T12:00:00Z'), NY), true, 'clocks go forward Sun Mar 14');
});

test('weeks are Mon–Sun in store time', () => {
  assert.deepEqual(digestWeeks(at('2026-11-30T13:00:00Z'), NY), {
    last: { start: '2026-11-23', end: '2026-11-29' },
    prior: { start: '2026-11-16', end: '2026-11-22' },
  });
  // Sunday 11pm New York is already Monday in UTC: still the same week in store time
  assert.equal(digestWeeks(at('2026-11-30T04:00:00Z'), NY).last.start, '2026-11-16');
});

test('week-over-week change labels', () => {
  assert.equal(change(25, 20), '+25%');
  assert.equal(change(10, 20), '-50%');
  assert.equal(change(5, 0), 'new');
  assert.equal(change(0, 5), 'gone');
  assert.equal(change(0, 0), 'flat');
  assert.equal(change(20, 20), 'flat');
});

test('only waking hours (7am–11pm) count toward the no-orders clock', () => {
  const h = 3600000;
  // Sun 11pm -> Mon 9am New York: only 7–9am counts
  assert.equal(activeMsBetween(Date.parse('2026-11-30T04:00:00Z'), Date.parse('2026-11-30T14:00:00Z'), NY), 2 * h);
  // a whole day, 7am -> next 7am: 16 waking hours
  assert.equal(activeMsBetween(Date.parse('2026-11-30T12:00:00Z'), Date.parse('2026-12-01T12:00:00Z'), NY), 16 * h);
  // across the night the clocks go back (Sat Oct 31 -> Sun Nov 1, 2026): still 16 waking hours per day
  assert.equal(activeMsBetween(Date.parse('2026-10-31T11:00:00Z'), Date.parse('2026-11-01T12:00:00Z'), NY), 16 * h);
});

test('numbers in the commentary that are not in the data are caught', () => {
  const facts = { totals: { orders: 25, revenue: '$1,129.65', orders_change: '+25%' } };
  assert.deepEqual(unverifiedNumbers('• Orders up +25% to 25, revenue $1,129.65.', facts), []);
  assert.deepEqual(unverifiedNumbers('• Revenue grew 40% to $2,000.', facts), ['40', '2000']);
});
