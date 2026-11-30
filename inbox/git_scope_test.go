package inbox_test

import (
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

func gitFixture(t *testing.T, dir string, args ...string) {
	t.Helper()
	// #nosec G204 -- Test-defined arguments operate only on fixtures.
	cmd := exec.CommandContext(t.Context(), "git", append([]string{"-C", dir, "-c", "user.name=Commentry", "-c", "user.email=commentry@example.invalid", "-c", "commit.gpgSign=false"}, args...)...)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %s: %v", args, output, err)
	}
}

func gitScope(t *testing.T, dir string) inbox.GitScope {
	t.Helper()
	scope, err := inbox.CheckoutGitScope(t.Context(), dir)
	if err != nil || scope == nil {
		t.Fatalf("Git scope: %+v, %v", scope, err)
	}
	return *scope
}

// TestCheckoutGitScope separates worktrees and matches remote clone URLs.
func TestCheckoutGitScope(t *testing.T) {
	t.Parallel()
	main := t.TempDir()
	gitFixture(t, main, "init")
	gitFixture(t, main, "commit", "--allow-empty", "-m", "fixture")
	worktree := filepath.Join(t.TempDir(), "topic")
	gitFixture(t, main, "worktree", "add", "--detach", worktree)
	local := gitScope(t, main)
	topic := gitScope(t, worktree)
	if local.RepositoryKey != topic.RepositoryKey || local.WorktreeKey == topic.WorktreeKey {
		t.Fatalf("linked worktrees must share a repo but have distinct scopes: main=%+v topic=%+v", local, topic)
	}
	gitFixture(t, main, "remote", "add", "origin", "git@EXAMPLE.invalid:team/repo.git")
	remote := gitScope(t, main)
	if remote.Name != "repo" || remote.WorktreeKey != local.WorktreeKey || remote.RepositoryKey == local.RepositoryKey {
		t.Fatalf("adding an origin should refine the repo identity only: local=%+v remote=%+v", local, remote)
	}
	clone := t.TempDir()
	gitFixture(t, clone, "init")
	gitFixture(t, clone, "remote", "add", "origin", "https://user:example@example.invalid/team/repo")
	other := gitScope(t, clone)
	if other.RepositoryKey != remote.RepositoryKey || other.WorktreeKey == remote.WorktreeKey {
		t.Fatalf("clone spellings should match the same repo, not the same checkout: main=%+v other=%+v", remote, other)
	}
	gitFixture(t, clone, "remote", "set-url", "origin", "https://example.invalid/fork/repo")
	if fork := gitScope(t, clone); fork.RepositoryKey == remote.RepositoryKey {
		t.Fatal("a fork with the same name must not inherit the upstream scope")
	}
}

// TestCheckoutGitScopeOutsideGit keeps plain directories valid.
func TestCheckoutGitScopeOutsideGit(t *testing.T) {
	t.Parallel()
	if scope, err := inbox.CheckoutGitScope(t.Context(), t.TempDir()); scope != nil || err != nil {
		t.Fatalf("non-Git directory: %+v, %v", scope, err)
	}
}
