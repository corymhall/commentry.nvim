CREATE TABLE v2_empty_claim_receipts (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,actor_id,key),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;
CREATE INDEX v2_empty_claim_receipts_expiry ON v2_empty_claim_receipts(expires_at);

-- A successful claim records an attempt object. Only the no-work receipts expire.
INSERT INTO v2_empty_claim_receipts
  (workspace_id,actor_id,key,input_hash,result,expires_at)
SELECT workspace_id,actor_id,key,input_hash,result,
       CAST(strftime('%s','now') AS INTEGER)*1000+60000
FROM v2_receipts WHERE json_type(result,'$.attempt')='null';
DELETE FROM v2_receipts WHERE json_type(result,'$.attempt')='null';

CREATE TABLE v2_membership_recoveries (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  previous_fingerprint TEXT NOT NULL,
  replacement_fingerprint TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  PRIMARY KEY(workspace_id,actor_id,previous_fingerprint,replacement_fingerprint),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;
