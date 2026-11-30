CREATE TABLE v2_runtime_targets (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  checkout_key TEXT NOT NULL,
  target TEXT NOT NULL CHECK(json_valid(target)),
  PRIMARY KEY(workspace_id, project_id, actor_id, checkout_key),
  FOREIGN KEY(workspace_id, project_id) REFERENCES v2_projects(workspace_id,id),
  FOREIGN KEY(workspace_id, actor_id) REFERENCES v2_members(workspace_id,id)
) STRICT;
