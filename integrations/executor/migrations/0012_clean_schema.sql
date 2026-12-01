-- Clean single-owner schema cutover.
-- Drops all retired v2_* tables without migrating history and creates 9 STRICT tables.

DROP TABLE IF EXISTS v2_attempts;
DROP TABLE IF EXISTS v2_request_anchors;
DROP TABLE IF EXISTS v2_request_history;
DROP TABLE IF EXISTS v2_requests;
DROP TABLE IF EXISTS v2_comparisons;
DROP TABLE IF EXISTS v2_message_anchors;
DROP TABLE IF EXISTS v2_thread_anchors;
DROP TABLE IF EXISTS v2_thread_links;
DROP TABLE IF EXISTS v2_anchors;
DROP TABLE IF EXISTS v2_artifact_versions;
DROP TABLE IF EXISTS v2_content;
DROP TABLE IF EXISTS v2_artifacts;
DROP TABLE IF EXISTS v2_message_revisions;
DROP TABLE IF EXISTS v2_messages;
DROP TABLE IF EXISTS v2_unread_overrides;
DROP TABLE IF EXISTS v2_read_positions;
DROP TABLE IF EXISTS v2_membership_recoveries;
DROP TABLE IF EXISTS v2_changes;
DROP TABLE IF EXISTS v2_thread_sessions;
DROP TABLE IF EXISTS v2_collection_threads;
DROP TABLE IF EXISTS v2_threads;
DROP TABLE IF EXISTS v2_sessions;
DROP TABLE IF EXISTS v2_collections;
DROP TABLE IF EXISTS v2_repositories;
DROP TABLE IF EXISTS v2_runtime_targets;
DROP TABLE IF EXISTS v2_worktrees;
DROP TABLE IF EXISTS v2_repo_projects;
DROP TABLE IF EXISTS v2_projects;
DROP TABLE IF EXISTS v2_empty_claim_receipts;
DROP TABLE IF EXISTS v2_receipts;
DROP TABLE IF EXISTS v2_bootstraps;
DROP TABLE IF EXISTS v2_members;
DROP TABLE IF EXISTS v2_workspaces;

CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  repo_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE worktrees (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  worktree_key TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, worktree_key)
) STRICT;
CREATE INDEX worktrees_project ON worktrees(project_id, id);

CREATE TABLE threads (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  worktree_id TEXT REFERENCES worktrees(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('draft','open','resolved','discarded')),
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),
  author_label TEXT,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  unread_override INTEGER NOT NULL DEFAULT 0 CHECK(unread_override IN (0,1)),
  last_seq INTEGER NOT NULL DEFAULT 0,
  content_seq INTEGER NOT NULL DEFAULT 0,
  origin_thread_id TEXT REFERENCES threads(id),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX threads_project ON threads(project_id, worktree_id, id);
CREATE INDEX threads_last_seq ON threads(last_seq DESC, id);

CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  seq INTEGER NOT NULL,
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),
  author_label TEXT,
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) <= 16384),
  reply_to_id TEXT REFERENCES messages(id),
  delivery_id TEXT,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  UNIQUE(thread_id, seq)
) STRICT;
CREATE INDEX messages_thread_seq ON messages(thread_id, seq);

CREATE TABLE blobs (
  digest TEXT PRIMARY KEY NOT NULL,
  encoding TEXT NOT NULL CHECK(encoding IN ('text','base64')),
  data TEXT NOT NULL CHECK(length(CAST(data AS BLOB)) <= 262144)
) STRICT;

CREATE TABLE captures (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK(kind IN ('file','diff','text','quote')),
  label TEXT NOT NULL,
  media_type TEXT NOT NULL,
  digest TEXT NOT NULL REFERENCES blobs(digest),
  path TEXT,
  first_line INTEGER CHECK(first_line IS NULL OR first_line > 0),
  start_offset INTEGER,
  end_offset INTEGER,
  provenance_json TEXT CHECK(provenance_json IS NULL OR json_valid(provenance_json)),
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK(
    (start_offset IS NULL AND end_offset IS NULL) OR
    (start_offset IS NOT NULL AND end_offset IS NOT NULL AND start_offset >= 0 AND end_offset > start_offset)
  )
) STRICT;
CREATE INDEX captures_thread_seq ON captures(thread_id, seq);
CREATE INDEX captures_path ON captures(path, seq) WHERE path IS NOT NULL;

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  trigger_message_id TEXT REFERENCES messages(id),
  instructions TEXT NOT NULL CHECK(length(CAST(instructions AS BLOB)) BETWEEN 1 AND 16384),
  mode TEXT NOT NULL CHECK(mode IN ('queue','steer')),
  state TEXT NOT NULL CHECK(state IN ('queued','sent','working','completed','canceled')),
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
  target_session TEXT,
  result_message_id TEXT REFERENCES messages(id),
  created_seq INTEGER NOT NULL,
  updated_seq INTEGER NOT NULL
) STRICT;
CREATE INDEX deliveries_thread ON deliveries(thread_id, updated_seq DESC);
CREATE UNIQUE INDEX deliveries_one_open ON deliveries(thread_id) WHERE state IN ('queued','sent','working');
CREATE INDEX deliveries_trigger ON deliveries(thread_id, trigger_message_id) WHERE state <> 'canceled';

CREATE TABLE changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT REFERENCES projects(id),
  worktree_id TEXT REFERENCES worktrees(id),
  thread_id TEXT REFERENCES threads(id),
  kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX changes_project_seq ON changes(project_id, seq);
CREATE INDEX changes_worktree_seq ON changes(project_id, worktree_id, seq);
CREATE INDEX changes_thread_seq ON changes(thread_id, seq);

CREATE TABLE receipts (
  key TEXT PRIMARY KEY NOT NULL,
  op TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX receipts_expiry ON receipts(expires_at);
