-- Allow nullable project_id on threads (for global threads) and add thread_tags.
-- Rebuild threads and child tables in topological order with zero PRAGMAs.

CREATE TABLE threads_new (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT REFERENCES projects(id),
  worktree_id TEXT REFERENCES worktrees(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('draft','open','resolved','discarded')),
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),
  author_label TEXT,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  unread_override INTEGER NOT NULL DEFAULT 0 CHECK(unread_override IN (0,1)),
  last_seq INTEGER NOT NULL DEFAULT 0,
  content_seq INTEGER NOT NULL DEFAULT 0,
  origin_thread_id TEXT REFERENCES threads_new(id),
  created_at INTEGER NOT NULL,
  CHECK(worktree_id IS NULL OR project_id IS NOT NULL)
) STRICT;

INSERT INTO threads_new(
  id,project_id,worktree_id,title,status,author_kind,author_label,
  seen_seq,unread_override,last_seq,content_seq,origin_thread_id,created_at
)
SELECT
  id,project_id,worktree_id,title,status,author_kind,author_label,
  seen_seq,unread_override,last_seq,content_seq,NULL,created_at
FROM threads;

UPDATE threads_new
SET origin_thread_id = (
  SELECT origin_thread_id FROM threads WHERE threads.id = threads_new.id
)
WHERE EXISTS (
  SELECT 1 FROM threads WHERE threads.id = threads_new.id AND threads.origin_thread_id IS NOT NULL
);

CREATE TABLE messages_new (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads_new(id),
  seq INTEGER NOT NULL,
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),
  author_label TEXT,
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) <= 16384),
  reply_to_id TEXT REFERENCES messages_new(id),
  delivery_id TEXT,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  UNIQUE(thread_id, seq)
) STRICT;

INSERT INTO messages_new(
  id,thread_id,seq,author_kind,author_label,body,reply_to_id,delivery_id,created_at,edited_at
)
SELECT
  id,thread_id,seq,author_kind,author_label,body,NULL,delivery_id,created_at,edited_at
FROM messages;

UPDATE messages_new
SET reply_to_id = (
  SELECT reply_to_id FROM messages WHERE messages.id = messages_new.id
)
WHERE EXISTS (
  SELECT 1 FROM messages WHERE messages.id = messages_new.id AND messages.reply_to_id IS NOT NULL
);

CREATE TABLE captures_new (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads_new(id),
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

INSERT INTO captures_new(
  id,thread_id,kind,label,media_type,digest,path,first_line,
  start_offset,end_offset,provenance_json,seq,created_at
)
SELECT
  id,thread_id,kind,label,media_type,digest,path,first_line,
  start_offset,end_offset,provenance_json,seq,created_at
FROM captures;

CREATE TABLE deliveries_new (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads_new(id),
  trigger_message_id TEXT REFERENCES messages_new(id),
  instructions TEXT NOT NULL CHECK(length(CAST(instructions AS BLOB)) BETWEEN 1 AND 16384),
  mode TEXT NOT NULL CHECK(mode IN ('queue','steer')),
  state TEXT NOT NULL CHECK(state IN ('queued','sent','working','completed','canceled')),
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
  target_session TEXT,
  result_message_id TEXT REFERENCES messages_new(id),
  created_seq INTEGER NOT NULL,
  updated_seq INTEGER NOT NULL,
  snapshot_seq INTEGER
) STRICT;

INSERT INTO deliveries_new(
  id,thread_id,trigger_message_id,instructions,mode,state,generation,
  target_session,result_message_id,created_seq,updated_seq,snapshot_seq
)
SELECT
  id,thread_id,trigger_message_id,instructions,mode,state,generation,
  target_session,result_message_id,created_seq,updated_seq,snapshot_seq
FROM deliveries;

CREATE TABLE changes_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT REFERENCES projects(id),
  worktree_id TEXT REFERENCES worktrees(id),
  thread_id TEXT REFERENCES threads_new(id),
  kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

INSERT INTO changes_new(seq,project_id,worktree_id,thread_id,kind,record_id,at)
SELECT seq,project_id,worktree_id,thread_id,kind,record_id,at FROM changes;

DROP TABLE changes;
DROP TABLE deliveries;
DROP TABLE captures;
DROP TABLE messages;
DROP TABLE threads;

ALTER TABLE threads_new RENAME TO threads;
ALTER TABLE messages_new RENAME TO messages;
ALTER TABLE captures_new RENAME TO captures;
ALTER TABLE deliveries_new RENAME TO deliveries;
ALTER TABLE changes_new RENAME TO changes;

CREATE INDEX threads_project ON threads(project_id, worktree_id, id);
CREATE INDEX threads_last_seq ON threads(last_seq DESC, id);
CREATE INDEX threads_global ON threads(id) WHERE project_id IS NULL;
CREATE INDEX messages_thread_seq ON messages(thread_id, seq);
CREATE INDEX captures_thread_seq ON captures(thread_id, seq);
CREATE INDEX captures_path ON captures(path, seq) WHERE path IS NOT NULL;
CREATE INDEX deliveries_thread ON deliveries(thread_id, updated_seq DESC);
CREATE UNIQUE INDEX deliveries_one_open ON deliveries(thread_id) WHERE state IN ('queued','sent','working');
CREATE INDEX deliveries_trigger ON deliveries(thread_id, trigger_message_id) WHERE state <> 'canceled';
CREATE INDEX changes_project_seq ON changes(project_id, seq);
CREATE INDEX changes_worktree_seq ON changes(project_id, worktree_id, seq);
CREATE INDEX changes_thread_seq ON changes(thread_id, seq);
CREATE INDEX changes_global_seq ON changes(seq) WHERE project_id IS NULL;

CREATE TABLE thread_tags (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  tag TEXT NOT NULL,
  PRIMARY KEY(thread_id, tag)
) STRICT;
CREATE INDEX thread_tags_tag ON thread_tags(tag, thread_id);
