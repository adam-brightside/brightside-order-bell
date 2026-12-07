# 🛎️ Brightside Order Bell

Shopify online order → Slack channel post with a bell GIF, the parsed UTM breakdown, and the full landing URL for QA. A channel canvas tab keeps a running tally for **Lifetime / MTD / WTD** (order count, revenue, source breakdown) plus a ledger of recent orders (date, order #, value, source/medium, campaign, ad name, items).

Runs on Cloudflare Workers + D1 (SQLite). Free tier is plenty for this volume.

## What a post looks like

```
[bell gif]
🔔 New online order #1234 — $54.00
Landing Page = https://drinkbrightside.com/pages/smitten-with-the-small-stuff
Source = meta
Medium = paid-social
Campaign = sales-excl-customers
Content = sales-LAL-customers
Term = Ad name = smitten-if-your-vibe-cali-7s
Items
• 2× Product (12-pack)
Full URL (for QA)
https://drinkbrightside.com/pages/smitten-with-the-small-stuff?&utm_source=meta&...
Placed Sep 27, 2026, 4:57 PM EDT · attribution: landing_site · referrer: l.facebook.com
```

If the visit had no UTMs, Source/Medium fall back to the referrer domain (`google.com / referral`) or `(direct) / (none)`, and the post says it was inferred.

## Setup (about 20 minutes)

### 1. Slack app
1. Create the channel (e.g. `#online-orders`).
2. Go to api.slack.com/apps → **Create New App** → From scratch.
3. **OAuth & Permissions → Bot Token Scopes:** `chat:write`, `pins:write`, `canvases:write`, `channels:read` (add `groups:read` if the channel is private).
4. **Install to Workspace**, copy the **Bot User OAuth Token** (`xoxb-…`).
5. In the channel: `/invite @YourAppName`.
6. Channel ID: open the channel details → bottom of the About tab (starts with `C`).

### 2. Bell GIF
Upload your bell GIF to Shopify **Content → Files**, copy the `cdn.shopify.com` URL, and paste it into `BELL_GIF_URL` in `wrangler.toml`. Any public `.gif` URL works.

### 3. Deploy the worker
```bash
npm install
npx wrangler login
npx wrangler d1 create order-bell          # paste the database_id into wrangler.toml
npm run db:init                            # creates tables
# edit the [vars] in wrangler.toml (store domain, channel ID, gif URL, timezone)
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SHOPIFY_WEBHOOK_SECRET   # from step 4
npx wrangler secret put ADMIN_KEY                # any long random string
npm run deploy                                   # note the https://…workers.dev URL
```

### 4. Shopify webhook
Shopify admin → **Settings → Notifications → Webhooks → Create webhook**
- Event: **Order creation**, Format: **JSON**
- URL: `https://<your-worker>.workers.dev/webhooks/shopify/orders-create`
- The signing key shown at the bottom of that Webhooks page is your `SHOPIFY_WEBHOOK_SECRET`.
(If you register the webhook through a Shopify app instead, the secret is that app's client secret.)

### 5. Test
```bash
curl -X POST https://<your-worker>.workers.dev/admin/test -H "x-admin-key: <ADMIN_KEY>"
```
Posts a `[TEST]` order built from the `smitten-with-the-small-stuff` example link and creates the canvas tab. Test orders are never counted in totals. Then place a real order through a UTM'd link and check it end-to-end.

`POST /admin/refresh` (same header) rebuilds the canvas on demand.

## Optional: better attribution
By default the worker reads `landing_site` / `referring_site` from the order webhook. For more reliable UTMs, give it an Admin API token with `read_orders` scope:
```bash
npx wrangler secret put SHOPIFY_ADMIN_TOKEN
```
It will then pull Shopify's customer journey (the converting visit's landing page + parsed UTMs), retrying for a few seconds since that data can lag the webhook. Set `ATTRIBUTION = "first"` to use first-touch instead of last-touch.

## Config reference (`wrangler.toml` [vars])
| Var | Purpose |
|---|---|
| `SHOPIFY_STORE` | `your-store.myshopify.com` — admin links + GraphQL |
| `STOREFRONT_DOMAIN` | `drinkbrightside.com` — builds full URLs from Shopify's relative landing paths |
| `SLACK_CHANNEL_ID` | Channel to post to |
| `BELL_GIF_URL` | Public GIF URL (blank = no image) |
| `STORE_TIMEZONE` | Drives MTD/WTD boundaries |
| `WEEK_START` | `1` Monday, `0` Sunday |
| `ONLINE_SOURCE_NAMES` | Shopify `source_name` values that count as online (default `web`, which skips POS/draft/wholesale). Add others if needed, comma-separated |
| `DASHBOARD_MODE` | `canvas` = channel canvas tab (default); `message` = a pinned message edited in place |
| `SLACK_CANVAS_ID` | Optional override if the channel already has a canvas you want to use |

## Known limits
- **Lifetime starts at install.** Orders placed before the webhook existed aren't counted (a backfill script can be added).
- **Gross, not net.** Refunds and cancellations aren't subtracted.
- Shopify test-gateway orders (`order.test = true`) are posted with a `[TEST]` tag but not counted.
- Running both Brightside and Cantrip? Deploy a second copy with a different `name`, database, channel and webhook.

## Files
- `src/index.js` — webhook endpoint, HMAC check, order processing, optional GraphQL lookup
- `src/utm.js` — URL → Landing Page / Source / Medium / Campaign / Content / Term
- `src/slack.js` — Slack API + the bell message
- `src/dashboard.js` — Lifetime/MTD/WTD math and the canvas/pinned-message rendering
- `schema.sql`, `wrangler.toml`, `test/utm.test.js` (`npm test`)

## Google Sheet sync
Every real order is also appended to a Google Sheet (`Orders` tab, one row per order) with a live `Summary` tab (WTD / MTD / Lifetime, by source, by campaign & ad). An hourly job re-sends the last 35 days so any missed row fills itself in; duplicates are ignored by order ID. Setup: `google-sheet/Code.gs` + `SHEETS_WEBHOOK_URL` var + `SHEETS_SECRET` secret, then `POST /admin/sync-sheet` to backfill.

## Held bell (waits for Shopify visit data)
With Shopify credentials set, new orders are stored as pending and the bell posts once Shopify's customer journey is ready (checked every minute), or after `POST_MAX_WAIT_MINUTES` (default 10) with whatever data exists. The `posted` column is added to the database automatically.

## Missed webhooks (catch-up)
Every 5 minutes, and hourly over the last 48 hours, the Worker asks Shopify for recent orders and rings the bell for any online order the webhook never delivered. A late webhook can't double-ring: orders are stored once by ID.

## Source grouping
Sources and mediums are lowercased, and any non-organic Meta traffic (`facebook / paid`, `fb / <campaign>`, `ig / cpc`, …) is filed as `meta / paid-social` so the tallies add up. The raw tags stay in each order's Full URL.

## Chat with the bell in Slack
@mention the bell in a channel it's in, send it a direct message, or reply in a thread it's answering (no @ needed). It reacts with 👀, posts a placeholder, and the every-minute job replaces it with the answer (usually within a minute). It reads the thread so far for context, uses the same read-only tools as `/bell ask`, and in chat can also update the business brief and run the health checks when asked. Only members in `SLACK_COMMAND_USERS` get answers; others get a private note.

Setup in the Slack app (the one whose bot token the bell uses): **Event Subscriptions** on, Request URL `https://<worker>/slack/events`, bot events `app_mention`, `message.im`, `message.channels` (and `message.groups` for private channels); **OAuth & Permissions** scopes `app_mentions:read`, `im:history`, `channels:history`, `groups:history`, `reactions:write`, `chat:write`; **App Home → Messages Tab** on with "Allow users to send … messages"; then reinstall the app.

## /bell slash command
`/bell ask <question>`, `/bell brief`, `/bell digest`, `/bell profiles`, `/bell spend`, `/bell orders 72`, `/bell recheck 21`, `/bell fixslack 21`, `/bell normalize`, `/bell refresh`, `/bell test`, `/bell syncsheet`, `/bell shopify`, `/bell traffic`, `/bell trafficsync 60`, `/bell cantrip`, `/bell seo`, `/bell seosync 90`; `/bell help` lists them. The bell checks Slack's signature on every request (`SLACK_SIGNING_SECRET`), runs only for member IDs in `SLACK_COMMAND_USERS`, answers within Slack's 3 seconds, and posts the result to the caller only.

Setup: in the Slack app, **Slash Commands → Create New Command**: command `/bell`, Request URL `https://<worker>/slack/command`; reinstall the app; put **Basic Information → Signing Secret** in the `SLACK_SIGNING_SECRET` secret and your member ID (profile → ⋮ → Copy member ID) in `SLACK_COMMAND_USERS`.

## Weekly digest
Mondays at 8am store time (daylight saving included), the hourly job posts last week (Mon–Sun) vs the week before to `DIGEST_CHANNEL_ID`: orders, revenue, average order value, and the top 5 source/medium pairs, campaigns and ads (Term), each with its week-over-week change. Below the numbers, Claude (`claude-sonnet-5-5`, high effort) writes a plain-text analysis in four parts: *What happened*, *What's driving it*, *Recommendations* (3–5 specific, prioritised actions with the figures behind each and how to tell whether it worked) and *Watch next week*. It also gets a 6-week trend of orders, revenue, AOV and ad spend.

- Only the computed totals and top-5 lists are sent to the Anthropic API: no order numbers, items or customer details.
- The prompt forbids numbers that aren't in the data, and the Worker double-checks: any number in the commentary that isn't in the data is flagged under the post.
- If the API call fails, the numbers still post, with a note that the commentary failed.
- Needs the `ANTHROPIC_API_KEY` secret. Leave `DIGEST_CHANNEL_ID` blank to turn the digest (and alerts) off.

## Spend, ROAS and email in the digest
The digest adds three sections when their data is connected; each source is optional and a failure is noted under the post instead of stopping it.
- **Ad spend & ROAS.** Spend per platform and campaign, stored in D1 (`ad_spend`). ROAS = revenue the bell tracked from that platform's tagged orders ÷ spend, so every platform is judged the same way (not by its own reporting). MER = all online revenue ÷ all spend. Orders match a spend campaign when their `utm_campaign` is the campaign's name or ID.
  - **Meta:** pulled from the Marketing API (`META_AD_ACCOUNT_ID` var + `META_ACCESS_TOKEN` secret, a system-user token with `ads_read`), daily at 6am and before each digest.
  - **Google Ads:** `google-ads/spend-to-order-bell.js`, scheduled daily in Google Ads, posts the last 7 days to `POST /ingest/spend` (header `x-ingest-key: <INGEST_KEY>`).
  - **Vibe (streaming TV):** pulled daily at 6am from the Vibe Developer Platform (OAuth client credentials: `VIBE_CLIENT_ID` + `VIBE_CLIENT_SECRET` secrets, scopes `reporting:read advertisers:read`) as an async report: spend, impressions, households, completed views, and the purchases and revenue Vibe's pixel credits to the ads within 7 days. Those Vibe-reported figures are shown as "vibe's own count", separately, because they overlap with every other channel.
  - **Anything else:** post `{ "platform": "vibe", "rows": [{ "date": "YYYY-MM-DD", "campaign_id", "campaign_name", "spend", "impressions", "clicks" }] }` to the same endpoint. Streaming-TV spend is shown with a note rather than judged on tracked orders.
- **Email.** Klaviyo campaign and top-5 flow stats for the week (`KLAVIYO_API_KEY` secret, read-only, + `KLAVIYO_CONVERSION_METRIC_ID` var), next to the orders the bell tracked from each email.
- **Site funnel and list growth.** Product views → add to cart → checkout started → orders, with conversion rates, plus email and SMS subscribes and unsubscribes, from Klaviyo's event counts (same key).
- **Products and offers (from the bell's own data).** Units by product (add-ons like package protection left out), discount codes used, subscription-tagged orders (Skio's order tags), top landing pages, and orders by day and time of day. Discount codes and tags are recorded from the order webhook since this feature shipped; older orders and orders rung by the catch-up job don't have them, and the digest says how many orders the figures cover.
- **Who bought (OuterSignal).** OuterSignal has no read API, so an OuterSignal Playbook sends each newly enriched order to `POST /ingest/outersignal` (signed with `OUTERSIGNAL_WEBHOOK_SECRET`; `X-Signature-256: sha256=<hex HMAC of the body>`). The digest then shows new vs returning customers overall and by channel, and the age, gender, state, occupation and persona mix of last week's buyers, with how many orders are covered. Only these payload fields are used, and only coarse values are stored (`order_profiles`); job titles are reduced to a broad category and dropped:
  ```json
  { "order": "{{order.name}}", "order_count": "{{order.count}}", "total_spent": "{{order.total_spent}}",
    "age": "{{profile.age}}", "gender": "{{profile.gender}}", "state": "{{profile.state}}", "country": "{{profile.country}}",
    "persona": "{{profile.persona}}", "job_title": "{{profile.job_title}}" }
  ```
- **Worth a look.** Rule-based flags: campaigns to scale (ROAS ≥ 2x and ≥ 1.5× their platform, 2+ orders), campaigns with $50+ spend and no tracked orders, tagging gaps (paid orders whose campaign tag matches no spend), emails that sold, and emails to 500+ people with under 0.5% clicks.

## Going deeper: brief, memory, ad detail, questions
- **Business brief.** `/bell brief` shows it; `/bell brief set <text>`, `/bell brief add <text>`, `/bell brief clear` edit it (D1 `meta`, up to 4000 characters). Facts the data can't show: margins, break-even ROAS, target cost per new customer, budget, Amazon/Walmart sales, priorities. The analyst uses it to judge whether results are good enough. Write targets as numbers (e.g. "break-even ROAS is 1.8x") so it can quote them.
- **Memory.** Each week's analysis is saved (`digest_history`); the next one adds *Last week's advice*, judging each previous recommendation from the new numbers.
- **Meta ad detail.** Per-ad spend, frequency, CTR, CPC, CPM and Meta's own purchases for both weeks, joined to the orders the bell tracked to each ad (utm_term or utm_content = the ad's name or ID). Flags possible creative fatigue, clicks without orders, and ads to scale.
- **`/bell ask <question>`.** Claude (`claude-sonnet-5-5`) answers from the data, with read-only SQL over `orders`, `ad_spend`, `order_profiles` and `digest_history` (never `meta` or the queue) and the stored digests, plus the brief. Numbers in the answer that no lookup returned are flagged. Runs from the queue, so the answer arrives within about a minute; it costs a few cents per question.

## Anomaly alerts
Checked every 5 minutes; posted to `ALERT_CHANNEL_ID`, or `DIGEST_CHANNEL_ID` if that's not set (off if neither is).
- **No orders:** more than `NO_ORDER_ALERT_HOURS` (default 12) of waking time (7am–11pm store time) since the last order. Overnight hours don't count. One alert per quiet spell, until a new order arrives.
- **Weak attribution:** more than 60% of the last 10 orders are `(direct)` or posted before Shopify's visit data was ready. At most one alert per day.

## Adding credentials in Cloudflare
Add every key, token and secret under **Settings → Variables and Secrets** with **Type: Secret** (a Text variable's value is visible to anyone with dashboard access). `keep_vars = true` in `wrangler.toml` stops deploys from GitHub wiping variables added in the dashboard. Avoid saving while a build is running. `/bell spend` names any missing setting.

## Admin commands
All are `POST` with header `x-admin-key: <ADMIN_KEY>`, or run them from Slack with `/bell <command>` (below).

| Path | What it does |
|---|---|
| `/admin/test` | Posts a `[TEST]` order (not counted) |
| `/admin/refresh` | Rebuilds the canvas |
| `/admin/shopify-check` | Checks the Shopify token and runs the journey lookup on the last 5 orders |
| `/admin/traffic-sync?days=60` | Starts a background load of Shopify sessions per day and visit source into `site_traffic`, about 5 days a minute (the last 3 days also refresh daily at 6am, and before each digest) |
| `/admin/seo-check` | Google service account, Search Console properties it can see, a test query each for Search Console and GA4, and what's stored |
| `/admin/seo-sync?days=90` | Starts a background load of Search Console and GA4 history (about 4 days a minute); the last 6 days reload every morning |
| `/admin/cantrip-email` | Files Klaviyo-tagged orders and visits whose campaign isn't in our Klaviyo account (emails Cantrip sent that link here) as `cantrip / email`; also runs hourly |
| `/admin/traffic-check` | Shows the Shopify app's scopes and runs a few ShopifyQL sessions/funnel queries (needs `read_reports`) |
| `/admin/orders-check?hours=48` | Lists Shopify's recent orders with their `source_name` and whether each was rung, held, skipped or missed |
| `/admin/recheck?days=60` | Re-checks orders against Shopify's journey; run until "All done" |
| `/admin/fix-slack?days=60` | Edits old Slack posts to match stored data (needs `channels:history`); `&all=1` re-edits every post, paging with `&offset=N` |
| `/admin/normalize` | Applies the source grouping to orders stored before it existed; safe to re-run |
| `/admin/sync-sheet` | Re-sends every stored order to the Google Sheet |
| `/admin/profiles-check` | Shows whether OuterSignal profiles are arriving, how many match the bell's orders, and which fields are filled |
| `/admin/spend-check` | Refreshes Meta spend and shows which spend and email sources are connected, with 14 days of totals |
| `/admin/digest-now` | Posts last week's digest to `DIGEST_CHANNEL_ID` now (for testing; Monday's still goes out) |
