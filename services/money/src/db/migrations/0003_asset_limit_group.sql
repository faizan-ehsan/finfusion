-- M02 §4: the asset registry carries a tier-limit *reference*. Enforcement
-- belongs to the tier resolver once transfers exist (M03); this column gives it
-- something stable to key on, and means no asset can ship unclassified.

ALTER TABLE money.assets
  ADD COLUMN IF NOT EXISTS limit_group text NOT NULL DEFAULT 'fiat_local';

-- Backfill the seeded catalogue to match src/assets/registry.ts.
UPDATE money.assets SET limit_group = 'fiat_major'
  WHERE code IN ('USD','EUR','GBP','JPY','CHF','CAD','AUD','SGD','CNY');
UPDATE money.assets SET limit_group = 'crypto_stable'
  WHERE code IN ('USDT','USDC');
UPDATE money.assets SET limit_group = 'crypto_volatile'
  WHERE type = 'crypto' AND code NOT IN ('USDT','USDC');
