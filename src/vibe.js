// Vibe (streaming TV) spend and Vibe-attributed purchases, from the Vibe Developer Platform API.
// Auth: OAuth 2.0 client credentials (VIBE_CLIENT_ID + VIBE_CLIENT_SECRET, scopes reporting:read
// advertisers:read). Reports are async: create, poll until READY, download the JSON file.
// Docs: https://developers.vibe.co/docs/start-your-client-credentials-flow, /reference/createreport-1

import { saveSpend, notConnected } from './spend.js';

const BASE = 'https://api.vibe.co';
const REVISION = '2026-06-01';
const VIBE_TIMEZONES = ['UTC', 'America/New_York', 'America/Denver', 'America/Los_Angeles', 'America/Phoenix'];

export const vibeConnected = (env) => !!(env.VIBE_CLIENT_ID && env.VIBE_CLIENT_SECRET);

// Tokens last 30 minutes and can't be refreshed: get one per sync.
async function vibeToken(env) {
  const r = await fetch(`${BASE}/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${env.VIBE_CLIENT_ID}:${env.VIBE_CLIENT_SECRET}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'reporting:read advertisers:read' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Vibe token request failed (${r.status}): ${j.error_description || j.error || 'no details'}`);
  return j.access_token;
}

async function vibe(token, path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'X-Vibe-Revision': REVISION, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Vibe ${r.status}: ${j.error?.message || j.error_description || 'no details'}`);
  return j;
}

async function advertiserIds(env, token) {
  if (env.VIBE_ADVERTISER_ID) return String(env.VIBE_ADVERTISER_ID).split(',').map((s) => s.trim()).filter(Boolean);
  const j = await vibe(token, '/advertisers?limit=100');
  const ids = (j.data || []).map((a) => a.id).filter(Boolean);
  if (!ids.length) throw new Error('no advertisers visible to this Vibe app (set VIBE_ADVERTISER_ID?)');
  return ids;
}

const nextDay = (ymd) => {
  const t = new Date(`${ymd}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};

// Pulls daily spend, impressions and Vibe-attributed purchases per campaign for since..until (inclusive)
// and saves them. pollMs/maxPolls are only lowered by tests; Vibe asks for no more than one poll per 10s.
export async function syncVibeSpend(env, since, until, { pollMs = 10_000, maxPolls = 40 } = {}) {
  if (!vibeConnected(env)) return { skipped: notConnected(env, 'Vibe', ['VIBE_CLIENT_ID', 'VIBE_CLIENT_SECRET']) };
  const token = await vibeToken(env);
  const tz = VIBE_TIMEZONES.includes(env.STORE_TIMEZONE) ? env.STORE_TIMEZONE : 'America/New_York';
  let report = await vibe(token, '/reports', {
    start_date: since,
    end_date: nextDay(until), // exclusive
    timezone: tz,
    advertiser_ids: await advertiserIds(env, token),
    dimensions: ['campaign_id', 'campaign_name'],
    metrics: ['spend', 'impressions', 'households', 'completed_views', 'number_of_purchases', 'amount_of_purchases'],
    attribution_window: '7 days',
    granularity: 'DAY',
    format: 'JSON',
  });
  for (let i = 0; report.status !== 'READY' && i < maxPolls; i++) {
    if (report.status === 'FAILED') throw new Error(`Vibe report failed: ${report.failure_reason?.message || 'no reason given'}`);
    await new Promise((res) => setTimeout(res, pollMs));
    report = await vibe(token, `/reports/${report.id}`);
  }
  if (report.status !== 'READY') throw new Error(`Vibe report still ${report.status} after ${maxPolls} checks`);
  const file = await fetch(report.download_url); // pre-signed: no Authorization header
  if (!file.ok) throw new Error(`Vibe report download failed (${file.status})`);
  const rows = (await file.json()).map((r) => ({
    date: r.impression_date,
    campaign_id: r.campaign_id || r.campaign_name || 'unknown',
    campaign_name: r.campaign_name || null,
    spend: r.spend,
    impressions: r.impressions,
    clicks: 0,
    platform_purchases: r.number_of_purchases,
    platform_revenue: r.amount_of_purchases,
    extra: { households: r.households, completed_views: r.completed_views },
  }));
  return { saved: await saveSpend(env, 'vibe', rows) };
}
