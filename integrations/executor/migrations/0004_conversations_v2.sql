-- Commentry v2 stores discussion, evidence and delivery as independent records.
CREATE TABLE v2_workspaces (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL
) STRICT;

CREATE TABLE v2_members (
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('person','agent','service')),
  role TEXT NOT NULL CHECK(role IN ('owner','member','reader')),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,fingerprint)
) STRICT;
CREATE INDEX v2_members_identity ON v2_members(fingerprint,workspace_id,id) WHERE active=1;

CREATE TABLE v2_bootstraps (
  fingerprint TEXT NOT NULL,
  key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY(fingerprint,key)
) STRICT;

CREATE TABLE v2_receipts (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY(workspace_id,actor_id,key),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;

CREATE TABLE v2_projects (
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id)
) STRICT;

CREATE TABLE v2_repositories (
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT,
  PRIMARY KEY(workspace_id,id)
) STRICT;

CREATE TABLE v2_collections (
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id)
) STRICT;

CREATE TABLE v2_sessions (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  host TEXT NOT NULL,
  external_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,actor_id,runtime,host,external_id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;

CREATE TABLE v2_threads (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  project_id TEXT,
  actor_id TEXT NOT NULL,
  title TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0,1)),
  last_change INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,project_id) REFERENCES v2_projects(workspace_id,id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;
CREATE INDEX v2_threads_project ON v2_threads(workspace_id,project_id,id);

CREATE TABLE v2_collection_threads (
  workspace_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id,collection_id,thread_id),
  FOREIGN KEY(workspace_id,collection_id) REFERENCES v2_collections(workspace_id,id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id)
) STRICT;

CREATE TABLE v2_thread_sessions (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id,thread_id,session_id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,session_id) REFERENCES v2_sessions(workspace_id,id)
) STRICT;

CREATE TABLE v2_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  actor_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  thread_id TEXT,
  attention INTEGER NOT NULL CHECK(attention IN (0,1)),
  at INTEGER NOT NULL,
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id)
) STRICT;
CREATE INDEX v2_changes_workspace ON v2_changes(workspace_id,seq);
CREATE INDEX v2_changes_thread ON v2_changes(workspace_id,thread_id,seq);
CREATE INDEX v2_changes_attention ON v2_changes(workspace_id,thread_id,seq) WHERE attention=1;

CREATE TABLE v2_read_positions (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  seen INTEGER NOT NULL REFERENCES v2_changes(seq),
  PRIMARY KEY(workspace_id,thread_id,actor_id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;

CREATE TABLE v2_messages (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  reply_to TEXT,
  position INTEGER NOT NULL REFERENCES v2_changes(seq),
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,thread_id,position),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id),
  FOREIGN KEY(workspace_id,reply_to) REFERENCES v2_messages(workspace_id,id)
) STRICT;

CREATE TABLE v2_message_revisions (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=16384),
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,message_id,seq),
  FOREIGN KEY(workspace_id,message_id) REFERENCES v2_messages(workspace_id,id)
) STRICT;

CREATE TABLE v2_artifacts (
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id)
) STRICT;

CREATE TABLE v2_content (
  workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
  digest TEXT NOT NULL,
  encoding TEXT NOT NULL CHECK(encoding IN ('text','base64')),
  data TEXT NOT NULL CHECK(length(CAST(data AS BLOB))<=262144),
  PRIMARY KEY(workspace_id,digest)
) STRICT;

CREATE TABLE v2_artifact_versions (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  digest TEXT NOT NULL,
  media_type TEXT NOT NULL,
  repository_id TEXT,
  path TEXT,
  revision TEXT,
  base_revision TEXT,
  side TEXT CHECK(side IN ('old','new')),
  first_line INTEGER CHECK(first_line>0),
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,artifact_id,seq),
  FOREIGN KEY(workspace_id,artifact_id) REFERENCES v2_artifacts(workspace_id,id),
  FOREIGN KEY(workspace_id,digest) REFERENCES v2_content(workspace_id,digest),
  FOREIGN KEY(workspace_id,repository_id) REFERENCES v2_repositories(workspace_id,id)
) STRICT;

CREATE TABLE v2_anchors (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision_id TEXT,
  version_id TEXT,
  start INTEGER,
  end INTEGER,
  PRIMARY KEY(workspace_id,id),
  CHECK((revision_id IS NULL) <> (version_id IS NULL)),
  CHECK((start IS NULL AND end IS NULL) OR
        (start IS NOT NULL AND end IS NOT NULL AND start>=0 AND end>start)),
  FOREIGN KEY(workspace_id,revision_id) REFERENCES v2_message_revisions(workspace_id,id),
  FOREIGN KEY(workspace_id,version_id) REFERENCES v2_artifact_versions(workspace_id,id)
) STRICT;

CREATE TABLE v2_thread_links (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  related_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('derived_from','related')),
  anchor_id TEXT,
  PRIMARY KEY(workspace_id,thread_id,related_id,kind),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,related_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,anchor_id) REFERENCES v2_anchors(workspace_id,id),
  CHECK(thread_id<>related_id)
) STRICT;
CREATE INDEX v2_thread_links_incoming ON v2_thread_links(workspace_id,related_id,thread_id,kind);

CREATE TABLE v2_thread_anchors (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  anchor_id TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  PRIMARY KEY(workspace_id,thread_id,anchor_id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,anchor_id) REFERENCES v2_anchors(workspace_id,id)
) STRICT;
CREATE INDEX v2_thread_anchors_order ON v2_thread_anchors(workspace_id,thread_id,seq);

CREATE TABLE v2_message_anchors (
  workspace_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  anchor_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,revision_id,anchor_id),
  UNIQUE(workspace_id,revision_id,position),
  FOREIGN KEY(workspace_id,revision_id) REFERENCES v2_message_revisions(workspace_id,id),
  FOREIGN KEY(workspace_id,anchor_id) REFERENCES v2_anchors(workspace_id,id)
) STRICT;

CREATE TABLE v2_comparisons (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  label TEXT NOT NULL,
  before_id TEXT NOT NULL,
  after_id TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,before_id) REFERENCES v2_anchors(workspace_id,id),
  FOREIGN KEY(workspace_id,after_id) REFERENCES v2_anchors(workspace_id,id)
) STRICT;
CREATE INDEX v2_comparisons_thread ON v2_comparisons(workspace_id,thread_id,seq);

CREATE TABLE v2_requests (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  instructions TEXT NOT NULL CHECK(length(CAST(instructions AS BLOB)) BETWEEN 1 AND 16384),
  trigger_revision_id TEXT,
  recipient_actor_id TEXT,
  recipient_session_id TEXT,
  mode TEXT NOT NULL CHECK(mode IN ('queue','steer')),
  state TEXT NOT NULL CHECK(state IN ('open','completed','canceled')),
  context_cursor INTEGER NOT NULL,
  created_seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  route_seq INTEGER NOT NULL REFERENCES v2_changes(seq),
  generation INTEGER NOT NULL DEFAULT 0,
  result_message_id TEXT,
  PRIMARY KEY(workspace_id,id),
  CHECK(recipient_actor_id IS NULL OR recipient_session_id IS NULL),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id),
  FOREIGN KEY(workspace_id,trigger_revision_id) REFERENCES v2_message_revisions(workspace_id,id),
  FOREIGN KEY(workspace_id,recipient_actor_id) REFERENCES v2_members(workspace_id,id),
  FOREIGN KEY(workspace_id,recipient_session_id) REFERENCES v2_sessions(workspace_id,id),
  FOREIGN KEY(workspace_id,result_message_id) REFERENCES v2_messages(workspace_id,id)
) STRICT;
CREATE INDEX v2_requests_thread ON v2_requests(workspace_id,thread_id,created_seq);
CREATE INDEX v2_requests_ready ON v2_requests(workspace_id,created_seq) WHERE state='open';

CREATE TABLE v2_request_history (
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  after_position INTEGER NOT NULL CHECK(after_position>=0),
  through_position INTEGER NOT NULL CHECK(through_position>=after_position),
  position INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,request_id,thread_id),
  UNIQUE(workspace_id,request_id,position),
  FOREIGN KEY(workspace_id,request_id) REFERENCES v2_requests(workspace_id,id),
  FOREIGN KEY(workspace_id,thread_id) REFERENCES v2_threads(workspace_id,id)
) STRICT;

CREATE TABLE v2_request_anchors (
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  anchor_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,request_id,anchor_id),
  UNIQUE(workspace_id,request_id,position),
  FOREIGN KEY(workspace_id,request_id) REFERENCES v2_requests(workspace_id,id),
  FOREIGN KEY(workspace_id,anchor_id) REFERENCES v2_anchors(workspace_id,id)
) STRICT;

CREATE TABLE v2_attempts (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT,
  expires_at INTEGER NOT NULL,
  received_at INTEGER,
  status TEXT NOT NULL CHECK(status IN ('active','released','expired','finished','canceled')),
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,request_id,generation),
  FOREIGN KEY(workspace_id,request_id) REFERENCES v2_requests(workspace_id,id),
  FOREIGN KEY(workspace_id,actor_id) REFERENCES v2_members(workspace_id,id),
  FOREIGN KEY(workspace_id,session_id) REFERENCES v2_sessions(workspace_id,id)
) STRICT;
CREATE UNIQUE INDEX v2_attempts_active ON v2_attempts(workspace_id,request_id) WHERE status='active';
