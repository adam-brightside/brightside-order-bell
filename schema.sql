CREATE TABLE IF NOT EXISTS orders (
  id                 TEXT PRIMARY KEY,   -- Shopify order id
  name               TEXT,               -- e.g. #1234
  created_at         TEXT NOT NULL,      -- ISO UTC
  local_date         TEXT NOT NULL,      -- YYYY-MM-DD in STORE_TIMEZONE (drives MTD/WTD)
  total_cents        INTEGER NOT NULL,
  currency           TEXT,
  items              TEXT,               -- JSON array of "2× Product (Variant)"
  landing_page       TEXT,
  full_url           TEXT,
  source             TEXT,
  medium             TEXT,
  campaign           TEXT,
  content            TEXT,
  term               TEXT,               -- ad name
  referrer           TEXT,
  attribution_method TEXT,
  posted             INTEGER NOT NULL DEFAULT 1, -- 0 = waiting for Shopify visit data before the bell
  slack_ts           TEXT,                       -- Slack message id, so posts can be edited
  discount_codes     TEXT,                       -- JSON array of codes used (null = not recorded)
  discount_cents     INTEGER,                    -- total discount on the order
  tags               TEXT                        -- Shopify order tags, comma-separated
);
CREATE INDEX IF NOT EXISTS idx_orders_local_date ON orders(local_date);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Shopify site sessions per day and visit source (created automatically; see src/traffic.js)
CREATE TABLE IF NOT EXISTS site_traffic (
  date            TEXT NOT NULL,   -- YYYY-MM-DD, store time
  referrer_source TEXT NOT NULL,   -- Shopify's referrer group: direct, social, search, email, unknown, ...
  utm_source      TEXT NOT NULL,   -- '' when the visit had no UTM tags
  utm_medium      TEXT NOT NULL,
  utm_campaign    TEXT NOT NULL,
  sessions            INTEGER NOT NULL,
  cart_sessions       INTEGER NOT NULL,  -- sessions that added to cart
  checkout_sessions   INTEGER NOT NULL,  -- sessions that reached checkout
  completed_sessions  INTEGER NOT NULL,  -- sessions that completed checkout
  PRIMARY KEY (date, referrer_source, utm_source, utm_medium, utm_campaign)
);

-- Ad spend per platform, campaign and day (created automatically on first use; see src/spend.js)
CREATE TABLE IF NOT EXISTS ad_spend (
  platform      TEXT NOT NULL,
  date          TEXT NOT NULL,
  campaign_id   TEXT NOT NULL,
  campaign_name TEXT,
  spend_cents   INTEGER NOT NULL,
  impressions   INTEGER,
  clicks        INTEGER,
  updated_at    TEXT,
  platform_purchases     INTEGER,
  platform_revenue_cents INTEGER,
  extra         TEXT,
  PRIMARY KEY (platform, date, campaign_id)
);

-- Per-order customer profiles from the OuterSignal webhook (created automatically; see src/outersignal.js)
CREATE TABLE IF NOT EXISTS order_profiles (
  order_name    TEXT PRIMARY KEY,
  received_at   TEXT,
  age           INTEGER,
  gender        TEXT,
  state         TEXT,
  country       TEXT,
  persona       TEXT,
  occupation    TEXT,
  order_count   INTEGER,
  total_spent_cents INTEGER
);
