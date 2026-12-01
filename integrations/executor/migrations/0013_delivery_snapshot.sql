-- Separate delivery dispatch snapshot cutoff from lifecycle updated_seq.
-- Keeps pinned messages and captures fixed across ack, cancel, and finish.

ALTER TABLE deliveries ADD COLUMN snapshot_seq INTEGER;
UPDATE deliveries SET snapshot_seq = updated_seq WHERE snapshot_seq IS NULL;
