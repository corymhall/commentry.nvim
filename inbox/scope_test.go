package inbox_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

// TestStateDirIgnoresNvimAppname verifies local state paths stay shared across
// Neovim profiles and Pi sessions.
func TestStateDirIgnoresNvimAppname(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_STATE_HOME", xdg)
	t.Setenv("NVIM_APPNAME", "custom-nvim-profile")

	dir, err := inbox.StateDir("")
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(xdg, "commentry")
	if dir != want {
		t.Fatalf("StateDir = %q, want %q", dir, want)
	}

	explicit := filepath.Join(t.TempDir(), "explicit")
	got, err := inbox.StateDir(explicit)
	if err != nil || got != explicit {
		t.Fatalf("explicit StateDir = %q, %v; want %q", got, err, explicit)
	}
}

// TestStateDirFallbackHome uses ~/.local/state/commentry when unset.
func TestStateDirFallbackHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("XDG_STATE_HOME", "")
	t.Setenv("HOME", home)
	t.Setenv("NVIM_APPNAME", "other")

	dir, err := inbox.StateDir("")
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(home, ".local", "state", "commentry")
	if dir != want {
		t.Fatalf("StateDir fallback = %q, want %q", dir, want)
	}
}

// TestScopeBindAndUnbind persists overrides per worktree without Executor.
func TestScopeBindAndUnbind(t *testing.T) {
	t.Parallel()
	state := filepath.Join(t.TempDir(), "state")
	main := t.TempDir()
	gitFixture(t, main, "init")
	gitFixture(t, main, "commit", "--allow-empty", "-m", "fixture")
	topic := filepath.Join(t.TempDir(), "topic")
	gitFixture(t, main, "worktree", "add", "--detach", topic)

	initial, err := inbox.ResolveScope(t.Context(), main, state)
	if err != nil {
		t.Fatal(err)
	}
	if initial.Override != nil || initial.Checkout.RepoKey == "" || initial.Checkout.WorktreeKey == "" {
		t.Fatalf("unexpected initial scope: %+v", initial)
	}

	bound, err := inbox.BindScope(t.Context(), main, state, inbox.ProjectOverride{
		ProjectID:  "proj_1",
		WorktreeID: "wt_1",
		Name:       "Primary",
	})
	if err != nil {
		t.Fatal(err)
	}
	if bound.Override == nil || bound.Override.ProjectID != "proj_1" || bound.Override.WorktreeID != "wt_1" {
		t.Fatalf("unexpected bound scope: %+v", bound)
	}

	// Linked worktree remains unaffected by main checkout's override.
	other, err := inbox.ResolveScope(t.Context(), topic, state)
	if err != nil {
		t.Fatal(err)
	}
	if other.Override != nil {
		t.Fatalf("sibling worktree inherited override: %+v", other.Override)
	}

	reloaded, err := inbox.ResolveScope(t.Context(), main, state)
	if err != nil || reloaded.Override == nil || reloaded.Override.ProjectID != "proj_1" {
		t.Fatalf("reloaded scope lost override: %+v, %v", reloaded, err)
	}

	unbound, err := inbox.UnbindScope(t.Context(), main, state)
	if err != nil || unbound.Override != nil {
		t.Fatalf("unbind failed: %+v, %v", unbound, err)
	}

	// Unbinding again is idempotent.
	if _, err := inbox.UnbindScope(t.Context(), main, state); err != nil {
		t.Fatalf("idempotent unbind failed: %v", err)
	}
}

// TestScopeOutsideGitAndErrors covers directory fallback and invalid inputs.
func TestScopeOutsideGitAndErrors(t *testing.T) {
	t.Parallel()
	state := filepath.Join(t.TempDir(), "state")
	plain := t.TempDir()

	scope, err := inbox.ResolveScope(t.Context(), plain, state)
	if err != nil {
		t.Fatal(err)
	}
	if scope.Checkout.RepoKey == "" || scope.Checkout.WorktreeKey == "" || scope.Checkout.Name != filepath.Base(plain) {
		t.Fatalf("unexpected non-git scope: %+v", scope)
	}

	if _, err := inbox.BindScope(t.Context(), plain, state, inbox.ProjectOverride{}); err == nil {
		t.Fatal("accepted empty project_id override")
	}

	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "overrides.json"), []byte("{bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := inbox.ResolveScope(t.Context(), plain, state); err == nil || !strings.Contains(err.Error(), "invalid Commentry overrides file") {
		t.Fatalf("expected corrupt overrides error, got %v", err)
	}
}
