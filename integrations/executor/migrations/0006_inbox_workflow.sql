-- Add state for pending comments and explicit unread without moving any threads.
ALTER TABLE v2_threads ADD COLUMN draft_state TEXT NOT NULL DEFAULT 'published'
  CHECK(draft_state IN ('published','pending','discarded'));

CREATE TABLE v2_unread_overrides (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  PRIMARY KEY(workspace_id,thread_id,actor_id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;

-- Optional client capture provenance not used to compute anchor coordinates.
ALTER TABLE v2_artifact_versions ADD COLUMN capture TEXT;

CREATE INDEX v2_requests_trigger ON v2_requests(workspace_id,thread_id,trigger_revision_id)
  WHERE state<>'canceled';
CREATE INDEX v2_requests_result ON v2_requests(workspace_id,result_message_id)
  WHERE result_message_id IS NOT NULL;
