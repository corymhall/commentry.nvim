-- Expire durable write receipts after 30 days so the table stays bounded.
ALTER TABLE v2_receipts ADD COLUMN expires_at INTEGER;
UPDATE v2_receipts
  SET expires_at = CAST(strftime('%s','now') AS INTEGER) * 1000 + 2592000000
  WHERE expires_at IS NULL;
CREATE INDEX v2_receipts_expiry ON v2_receipts(expires_at) WHERE expires_at IS NOT NULL;
