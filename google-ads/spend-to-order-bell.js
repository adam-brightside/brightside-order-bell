/**
 * Brightside Order Bell → daily Google Ads spend
 *
 * Paste into Google Ads: Tools → Bulk actions → Scripts → + (new script). Set INGEST_KEY below to the
 * same value as the Worker's INGEST_KEY secret, click Authorize, then Preview to test, and schedule it
 * to run Daily. Each run sends the last 7 days of spend per campaign (Google revises recent days),
 * and the Worker replaces what it had for those days. It only reads your Google Ads data.
 */

var ORDER_BELL_URL = 'https://brightside-order-bell.otb-order-bell.workers.dev/ingest/spend';
var INGEST_KEY = 'PASTE_THE_SAME_VALUE_AS_THE_WORKER_INGEST_KEY';

function main() {
  var query =
    'SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks ' +
    'FROM campaign WHERE segments.date DURING LAST_7_DAYS AND metrics.cost_micros > 0';
  var rows = [];
  var it = AdsApp.search(query);
  while (it.hasNext()) {
    var r = it.next();
    rows.push({
      date: r.segments.date,
      campaign_id: String(r.campaign.id),
      campaign_name: r.campaign.name,
      spend: Number(r.metrics.costMicros) / 1e6,
      impressions: Number(r.metrics.impressions),
      clicks: Number(r.metrics.clicks),
    });
  }
  var res = UrlFetchApp.fetch(ORDER_BELL_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-ingest-key': INGEST_KEY },
    payload: JSON.stringify({ platform: 'google', rows: rows }),
    muteHttpExceptions: true,
  });
  Logger.log('Sent ' + rows.length + ' rows. Order Bell replied ' + res.getResponseCode() + ': ' + res.getContentText());
  if (res.getResponseCode() !== 200) throw new Error('Order Bell rejected the spend: ' + res.getContentText());
}
