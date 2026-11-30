package agent

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/corymhall/commentry.nvim/executor"
	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/corymhall/commentry.nvim/pibridge"
)

// TestMain supplies the Rex subprocess fixture without a running Rex server.
func TestMain(m *testing.M) {
	if filename := os.Getenv("COMMENTRY_TEST_REX_FIXTURE"); filename != "" {
		if err := fakeRexAction(filename); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type rexFixture struct {
	Agent  rexAgent   `json:"agent"`
	Others []rexAgent `json:"others,omitempty"`
	Reject bool       `json:"reject"`
}

func fakeRexAction(filename string) error {
	// #nosec G304 G703 -- This is the private fixture selected by the parent test.
	raw, err := os.ReadFile(filename)
	if err != nil {
		return err
	}
	var fixture rexFixture
	if err = json.Unmarshal(raw, &fixture); err != nil {
		return err
	}
	if len(os.Args) != 7 || os.Args[1] != "--autostart=false" || os.Args[2] != "do" {
		return fmt.Errorf("unexpected Rex invocation: %v", os.Args)
	}
	action := os.Args[3]
	var args map[string]string
	if err = json.NewDecoder(os.Stdin).Decode(&args); err != nil {
		return err
	}
	switch action {
	case "agent_list":
		return json.NewEncoder(os.Stdout).Encode(map[string]any{"agents": append([]rexAgent{fixture.Agent}, fixture.Others...)})
	case "agent_get":
		return fakeRexInspect(fixture, args["target"])
	case "agent_queue", "agent_steer", "agent_focus":
		return fakeRexDelivery(filename, action, args, fixture.Reject)
	default:
		return fmt.Errorf("unexpected action %s", action)
	}
}

func fakeRexInspect(fixture rexFixture, target string) error {
	for _, a := range append([]rexAgent{fixture.Agent}, fixture.Others...) {
		if a.ID == target {
			return json.NewEncoder(os.Stdout).Encode(a)
		}
	}
	return fmt.Errorf("agent changed")
}

func fakeRexDelivery(filename, action string, args map[string]string, reject bool) error {
	// #nosec G304 G703 -- The log lives beside the parent test's private fixture.
	file, err := os.OpenFile(filename+".log", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	args["action"] = action
	writeErr := json.NewEncoder(file).Encode(args)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	if reject {
		return fmt.Errorf("test rejection")
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"submitted": true, "target": args["target"], "mode": strings.TrimPrefix(action, "agent_")})
}

type fixture struct {
	directory string
	project   string
	file      string
	agent     inbox.Agent
	native    rexFixture
}

func fakeRex(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	project, err := inbox.Project(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{directory: filepath.Join(root, "data"), project: project, file: filepath.Join(root, "rex.json")}
	f.native.Agent = rexAgent{ID: "session/block/123", Session: "session", Block: "block", Harness: "codex", CWD: project, Name: "Existing Codex", State: "working"}
	f.agent = inbox.Agent{ID: f.native.Agent.ID, Harness: "codex", Project: project, RexSession: "session", RexBlock: "block"}
	f.save(t)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(binary, filepath.Join(root, "rex")); err != nil {
		t.Fatal(err)
	}
	tools, err := filepath.Abs("../tests/fixtures")
	if err != nil {
		t.Fatal(err)
	}
	shim, err := os.Stat(filepath.Join(tools, "executor"))
	if err != nil || shim.Mode()&0o111 == 0 {
		t.Fatalf("missing executable test fixture in %s: %v", tools, err)
	}
	t.Setenv("PATH", strings.Join([]string{root, tools, os.Getenv("PATH")}, string(os.PathListSeparator)))
	t.Setenv("COMMENTRY_TEST_REX_FIXTURE", f.file)
	t.Setenv("COMMENTRY_TEST_EXECUTOR", "1")
	t.Setenv("COMMENTRY_V2_FIXTURE_DB", "")
	return f
}

func (f *fixture) save(t *testing.T) {
	t.Helper()
	raw, err := json.Marshal(f.native)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(f.file, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestResumeRejectsReplacementPiConversation covers a logical session switch
// while a claim is waiting for approval in the same Rex process.
func TestResumeRejectsReplacementPiConversation(t *testing.T) {
	f := fakeRex(t)
	f.native.Agent.Harness = "pi"
	f.agent.Harness = "pi"
	f.save(t)
	ctx := t.Context()
	t.Setenv("COMMENTRY_PI_TRANSPORT", "native")
	t.Setenv("COMMENTRY_V2_FIXTURE_BROWSER", "1")
	root, err := os.MkdirTemp("/tmp", "commentry-pi-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("COMMENTRY_PI_RUNTIME_DIR", root)
	trace := filepath.Join(root, "calls")
	t.Setenv("COMMENTRY_V2_FIXTURE_CLI_TRACE", trace)
	switched, sent := workspacePiReceiver(t, f)

	client := executor.Client{Directory: f.directory}
	call := func(tool string, input map[string]any, out any) {
		t.Helper()
		if err := client.Call(ctx, "v2."+tool, input, out); err != nil {
			t.Fatal(err)
		}
	}
	var scope struct {
		Workspace string `json:"workspace"`
	}
	call("workspaces.create", map[string]any{"name": "Test", "actor_name": "Owner", "key": "test-pi-workspace"}, &scope)
	var project struct {
		ID string `json:"id"`
	}
	call("projects.create", map[string]any{"workspace": scope.Workspace, "name": "Project", "key": "test-pi-project"}, &project)
	call("threads.create", map[string]any{
		"workspace": scope.Workspace, "project_id": project.ID, "key": "test-pi-thread",
		"title": "Wait for approval", "message": map[string]string{"body": "Review this"},
	}, nil)
	options := WorkspaceDelivery{Workspace: scope.Workspace, ProjectID: project.ID, Action: "send-all"}
	if _, err := SelectWorkspaceTarget(ctx, f.directory, f.project, f.agent.ID, options); err != nil {
		t.Fatal(err)
	}
	if got, err := DeliverWorkspace(ctx, f.directory, f.project, options); err == nil || !strings.Contains(err.Error(), "fixture-approval") || got.Sent != 0 {
		t.Fatalf("did not pause native claim: %+v, %v", got, err)
	}
	switched.Store(true)
	options.Action, options.ResumeID = "resume-claim", "fixture-approval"
	if got, err := DeliverWorkspace(ctx, f.directory, f.project, options); err == nil || !strings.Contains(err.Error(), "Pi conversation changed") || got.Sent != 0 {
		t.Fatalf("replacement conversation could consume approval: %+v, %v", got, err)
	}
	// #nosec G304 -- Trace is generated in this test's private directory.
	raw, err := os.ReadFile(trace)
	if err != nil || strings.Contains(string(raw), `"command":"resume"`) || sent.Load() != 0 {
		t.Fatalf("stale conversation reached resume or submit: %s, %v", raw, err)
	}
	switched.Store(false)
	if got, err := DeliverWorkspace(ctx, f.directory, f.project, options); err != nil || got.Sent != 1 || sent.Load() != 1 {
		t.Fatalf("original conversation did not receive approved work once: %+v, %v", got, err)
	}
}

// TestManagedTargetRejectsSiblingCheckout protects delivery after a process
// stays in the same pane but moves into another worktree.
func TestManagedTargetRejectsSiblingCheckout(t *testing.T) {
	f := fakeRex(t)
	run := func(args ...string) {
		t.Helper()
		// #nosec G204 -- The arguments operate only on a local test fixture.
		cmd := exec.CommandContext(t.Context(), "git", append([]string{"-C", f.project}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s: %v", args, out, err)
		}
	}
	run("init", "-q")
	run("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "fixture")
	sibling := filepath.Join(t.TempDir(), "linked")
	run("worktree", "add", "--detach", sibling)

	if state, err := sessionState(t.Context(), f.agent, true); err != nil || state != "working" {
		t.Fatalf("original worktree did not match: %q, %v", state, err)
	}
	f.native.Agent.CWD = sibling
	f.save(t)
	if _, err := sessionState(t.Context(), f.agent, true); err == nil {
		t.Fatal("managed target was accepted from a sibling worktree")
	}
}

func workspacePiReceiver(t *testing.T, f *fixture) (*atomic.Bool, *atomic.Int32) {
	t.Helper()
	listener, err := net.Listen("unix", pibridge.Socket(f.agent.ID))
	if err != nil {
		t.Fatal(err)
	}
	var switched atomic.Bool
	var sent atomic.Int32
	server := &http.Server{ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		active := "original-pi-conversation"
		if switched.Load() {
			active = "replacement-pi-conversation"
		}
		if r.URL.Path == "/deliver" {
			sent.Add(1)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"target": f.agent.ID, "session": active, "project": f.project,
			"directory": f.directory, "submitted": true, "mode": "queue",
		})
	})}
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = server.Serve(listener)
	}()
	t.Cleanup(func() {
		_ = server.Close()
		<-serveDone
	})
	return &switched, &sent
}
