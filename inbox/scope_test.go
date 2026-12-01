package inbox_test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

// TestStateDirIgnoresNvimAppname verifies local state paths stay shared across
// Neovim profiles and Pi sessions.
func TestStateDirIgnoresNvimAppname(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("COMMENTRY_INBOX_DIR", "")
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

// TestStateDirPrecedence verifies --directory > COMMENTRY_INBOX_DIR >
// $XDG_STATE_HOME/commentry > ~/.local/state/commentry.
func TestStateDirPrecedence(t *testing.T) {
	home := t.TempDir()
	xdg := filepath.Join(t.TempDir(), "xdg")
	envDir := filepath.Join(t.TempDir(), "env-inbox")
	explicit := filepath.Join(t.TempDir(), "flag-dir")

	t.Setenv("HOME", home)
	t.Setenv("XDG_STATE_HOME", xdg)
	t.Setenv("COMMENTRY_INBOX_DIR", envDir)

	if got, err := inbox.StateDir(explicit); err != nil || got != explicit {
		t.Fatalf("explicit override = (%q, %v), want %q", got, err, explicit)
	}
	if got, err := inbox.StateDir(""); err != nil || got != envDir {
		t.Fatalf("COMMENTRY_INBOX_DIR = (%q, %v), want %q", got, err, envDir)
	}

	t.Setenv("COMMENTRY_INBOX_DIR", "")
	wantXDG := filepath.Join(xdg, "commentry")
	if got, err := inbox.StateDir(""); err != nil || got != wantXDG {
		t.Fatalf("XDG_STATE_HOME = (%q, %v), want %q", got, err, wantXDG)
	}

	t.Setenv("XDG_STATE_HOME", "")
	wantHome := filepath.Join(home, ".local", "state", "commentry")
	if got, err := inbox.StateDir(""); err != nil || got != wantHome {
		t.Fatalf("HOME fallback = (%q, %v), want %q", got, err, wantHome)
	}
}

// TestStateDirFallbackHome uses ~/.local/state/commentry when unset.
func TestStateDirFallbackHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("COMMENTRY_INBOX_DIR", "")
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

func runConcurrent(t *testing.T, count int, fn func(idx int) error) {
	t.Helper()
	var wg sync.WaitGroup
	errs := make(chan error, count)
	for i := range count {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if err := fn(idx); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func assertOverrideProjectID(t *testing.T, dir, state, wantProjectID string) {
	t.Helper()
	scope, err := inbox.ResolveScope(t.Context(), dir, state)
	if err != nil {
		t.Fatalf("ResolveScope(%s): %v", dir, err)
	}
	if wantProjectID == "" {
		if scope.Override != nil {
			t.Fatalf("expected unbound checkout, got %+v", scope.Override)
		}
		return
	}
	if scope.Override == nil || scope.Override.ProjectID != wantProjectID {
		t.Fatalf("override = %+v, want project_id %q", scope.Override, wantProjectID)
	}
}

// TestConcurrentScopeUpdatesPreserveAllCheckouts verifies concurrent writes to
// overrides.json are serialized and never drop unrelated checkout bindings.
func TestConcurrentScopeUpdatesPreserveAllCheckouts(t *testing.T) {
	t.Parallel()
	state := filepath.Join(t.TempDir(), "state")
	ctx := t.Context()

	const count = 16
	dirs := make([]string, count)
	for i := range count {
		dirs[i] = t.TempDir()
	}

	runConcurrent(t, count, func(idx int) error {
		ov := inbox.ProjectOverride{
			ProjectID:  fmt.Sprintf("proj_%d", idx),
			WorktreeID: fmt.Sprintf("wt_%d", idx),
		}
		_, err := inbox.BindScope(ctx, dirs[idx], state, ov)
		return err
	})
	for i, dir := range dirs {
		assertOverrideProjectID(t, dir, state, fmt.Sprintf("proj_%d", i))
	}

	// Concurrently unbind even indices while re-binding odd indices.
	runConcurrent(t, count, func(idx int) error {
		if idx%2 == 0 {
			_, err := inbox.UnbindScope(ctx, dirs[idx], state)
			return err
		}
		ov := inbox.ProjectOverride{ProjectID: fmt.Sprintf("proj_updated_%d", idx)}
		_, err := inbox.BindScope(ctx, dirs[idx], state, ov)
		return err
	})
	for i, dir := range dirs {
		wantProj := ""
		if i%2 != 0 {
			wantProj = fmt.Sprintf("proj_updated_%d", i)
		}
		assertOverrideProjectID(t, dir, state, wantProj)
	}
}
