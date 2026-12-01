package cmd_test

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/corymhall/commentry.nvim/cmd"
)

type cliEnvelope struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

func runCLI(t *testing.T, stdin string, args ...string) (cliEnvelope, error) {
	t.Helper()
	var out, errBuf bytes.Buffer
	root := cmd.NewRootCmd()
	root.SetOut(&out)
	root.SetErr(&errBuf)
	if stdin != "" {
		root.SetIn(strings.NewReader(stdin))
	}
	root.SetArgs(args)
	err := root.ExecuteContext(t.Context())
	var env cliEnvelope
	if decErr := json.Unmarshal(out.Bytes(), &env); decErr != nil {
		t.Fatalf("stdout is not valid JSON envelope: %q (decode: %v, cmd err: %v)", out.String(), decErr, err)
	}
	if env.OK != (err == nil) {
		t.Fatalf("envelope ok=%v inconsistent with exit err=%v (stdout=%s)", env.OK, err, out.String())
	}
	return env, err
}

// TestScopeCommandsContract exercises scope, scope bind, and scope unbind JSON
// contracts without contacting Executor.
func TestScopeCommandsContract(t *testing.T) {
	t.Parallel()
	state := filepath.Join(t.TempDir(), "state")
	project := t.TempDir()

	env, err := runCLI(t, "", "--directory", state, "scope", "--project", project)
	if err != nil || !env.OK {
		t.Fatalf("scope failed: %+v, %v", env, err)
	}
	var scope struct {
		Project   string `json:"project"`
		Directory string `json:"directory"`
		Checkout  struct {
			RepoKey     string `json:"repo_key"`
			WorktreeKey string `json:"worktree_key"`
			Name        string `json:"name"`
		} `json:"checkout"`
		Override *struct {
			ProjectID  string `json:"project_id"`
			WorktreeID string `json:"worktree_id"`
		} `json:"override"`
	}
	if err := json.Unmarshal(env.Result, &scope); err != nil {
		t.Fatal(err)
	}
	if scope.Directory != state || scope.Checkout.RepoKey == "" || scope.Checkout.WorktreeKey == "" || scope.Override != nil {
		t.Fatalf("unexpected scope result: %+v", scope)
	}

	// Missing project-id fails with ok=false and non-zero exit error.
	badEnv, badErr := runCLI(t, "", "--directory", state, "scope", "bind", "--project", project)
	if badErr == nil || badEnv.OK || !strings.Contains(badEnv.Error, "project_id") {
		t.Fatalf("expected bind validation error, got env=%+v err=%v", badEnv, badErr)
	}

	boundEnv, err := runCLI(t, "", "--directory", state, "scope", "bind", "--project", project, "--project-id", "proj_9", "--worktree-id", "wt_2")
	if err != nil || !boundEnv.OK {
		t.Fatalf("scope bind failed: %+v, %v", boundEnv, err)
	}
	if err := json.Unmarshal(boundEnv.Result, &scope); err != nil || scope.Override == nil || scope.Override.ProjectID != "proj_9" || scope.Override.WorktreeID != "wt_2" {
		t.Fatalf("unexpected bound scope: %+v, %v", scope, err)
	}

	unboundEnv, err := runCLI(t, "", "--directory", state, "scope", "unbind", "--project", project)
	if err != nil || !unboundEnv.OK {
		t.Fatalf("scope unbind failed: %+v, %v", unboundEnv, err)
	}
	scope.Override = nil
	if err := json.Unmarshal(unboundEnv.Result, &scope); err != nil || scope.Override != nil {
		t.Fatalf("unexpected unbound scope: %+v, %v", scope, err)
	}
}

// TestAgentCommandsContract checks pure-local status, detach, deliver error
// envelopes, and flag/arg validation consistency.
func TestAgentCommandsContract(t *testing.T) {
	t.Parallel()
	state := filepath.Join(t.TempDir(), "state")
	project := t.TempDir()

	statusEnv, err := runCLI(t, "", "--directory", state, "agent", "status", "--project", project)
	if err != nil || !statusEnv.OK {
		t.Fatalf("agent status failed: %+v, %v", statusEnv, err)
	}
	var status struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal(statusEnv.Result, &status); err != nil || status.State != "detached" {
		t.Fatalf("unexpected status: %s, %v", statusEnv.Result, err)
	}

	detachEnv, err := runCLI(t, "", "--directory", state, "agent", "detach", "--project", project)
	if err != nil || !detachEnv.OK {
		t.Fatalf("agent detach failed: %+v, %v", detachEnv, err)
	}

	// Missing required arg emits JSON error envelope and fails.
	argEnv, argErr := runCLI(t, "", "--directory", state, "agent", "select", "--project", project)
	if argErr == nil || argEnv.OK || argEnv.Error == "" {
		t.Fatalf("expected arg error envelope, got %+v, %v", argEnv, argErr)
	}

	// Unknown flag emits JSON error envelope and fails.
	flagEnv, flagErr := runCLI(t, "", "scope", "--bogus")
	if flagErr == nil || flagEnv.OK || !strings.Contains(flagEnv.Error, "unknown flag") {
		t.Fatalf("expected flag error envelope, got %+v, %v", flagEnv, flagErr)
	}

	// Deliver with invalid mode or no selected target fails cleanly.
	modeEnv, modeErr := runCLI(t, "COMMENTRY_BATCH", "--directory", state, "agent", "deliver", "--project", project, "--mode", "invalid")
	if modeErr == nil || modeEnv.OK || !strings.Contains(modeEnv.Error, "unknown delivery mode") {
		t.Fatalf("expected mode error, got %+v, %v", modeEnv, modeErr)
	}
	noneEnv, noneErr := runCLI(t, "COMMENTRY_BATCH", "--directory", state, "agent", "deliver", "--project", project, "--mode", "queue")
	if noneErr == nil || noneEnv.OK || !strings.Contains(noneEnv.Error, "no agent selected") {
		t.Fatalf("expected no-agent error, got %+v, %v", noneEnv, noneErr)
	}
}

// TestHelpExitsZeroWithoutJSON verifies --help remains human-readable.
func TestHelpExitsZeroWithoutJSON(t *testing.T) {
	t.Parallel()
	var out bytes.Buffer
	root := cmd.NewRootCmd()
	root.SetOut(&out)
	root.SetErr(&out)
	root.SetArgs([]string{"--help"})
	if err := root.ExecuteContext(t.Context()); err != nil {
		t.Fatalf("--help failed: %v", err)
	}
	if !strings.Contains(out.String(), "scope") || !strings.Contains(out.String(), "agent") {
		t.Fatalf("unexpected help output: %s", out.String())
	}
}
