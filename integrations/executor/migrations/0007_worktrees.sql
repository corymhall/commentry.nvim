CREATE TABLE v2_repo_projects (
  workspace_id TEXT NOT NULL,
  repository_key TEXT NOT NULL,
  project_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, repository_key),
  FOREIGN KEY(workspace_id, project_id) REFERENCES v2_projects(workspace_id, id)
) STRICT;

CREATE TABLE v2_worktrees (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, project_id, id),
  FOREIGN KEY(workspace_id, project_id) REFERENCES v2_projects(workspace_id, id)
) STRICT;

ALTER TABLE v2_threads ADD COLUMN worktree_id TEXT;
CREATE INDEX v2_threads_worktree ON v2_threads(workspace_id, project_id, worktree_id, id);
