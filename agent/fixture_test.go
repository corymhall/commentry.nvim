package agent

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/corymhall/commentry.nvim/pibridge"
)

// TestMain supplies Rex and agentapi subprocess fixtures without live daemons.
func TestMain(m *testing.M) {
	if mode := os.Getenv("COMMENTRY_TEST_AGENTAPI_MODE"); mode != "" && len(os.Args) > 1 && (os.Args[1] == "get-conversation-metadata" || os.Args[1] == "send-message") {
		if err := fakeAgyClientAction(mode); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	if filename := os.Getenv("COMMENTRY_TEST_REX_FIXTURE"); filename != "" {
		if err := fakeRexAction(filename); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func fakeAgyClientAction(mode string) error {
	if logPath := os.Getenv("COMMENTRY_TEST_AGENTAPI_LOG"); logPath != "" {
		// #nosec G304 G703 -- Private test fixture log path controlled by parent test.
		file, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		_ = json.NewEncoder(file).Encode(map[string]any{"args": os.Args[1:]})
		_ = file.Close()
	}
	switch os.Args[1] {
	case "get-conversation-metadata":
		if mode == "probe-fail" {
			return fmt.Errorf("NotFound: conversation missing")
		}
		_, _ = fmt.Fprintf(os.Stdout, `{"response":{"conversationMetadata":{"metadata":{"rootConversationId":%q}}}}`+"\n", os.Args[2])
		return nil
	case "send-message":
		if mode == "send-fail" {
			return fmt.Errorf("connection refused")
		}
		_, _ = fmt.Fprintln(os.Stdout, `{"response":{"sendMessage":{}}}`)
		return nil
	default:
		return fmt.Errorf("unexpected agentapi command %q", os.Args[1])
	}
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
		if a.ID == target || a.Block == target {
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
	stateDir string
	project  string
	file     string
	target   Target
	native   rexFixture
}

func fakeRex(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	project, err := inbox.Project(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	xdg := filepath.Join(root, "xdg-state")
	f := &fixture{
		stateDir: filepath.Join(xdg, "commentry"),
		project:  project,
		file:     filepath.Join(root, "rex.json"),
	}
	f.native.Agent = rexAgent{ID: "session/block/123", Session: "session", Block: "block", Harness: "codex", CWD: project, Name: "Existing Codex", State: "working"}
	f.target = Target{ID: f.native.Agent.ID, Harness: "codex", Project: project, Name: "Existing Codex", RexSession: "session", RexBlock: "block"}
	f.save(t)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(binary, filepath.Join(root, "rex")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", strings.Join([]string{root, os.Getenv("PATH")}, string(os.PathListSeparator)))
	t.Setenv("COMMENTRY_TEST_REX_FIXTURE", f.file)
	t.Setenv("COMMENTRY_INBOX_DIR", "")
	t.Setenv("XDG_STATE_HOME", xdg)
	t.Setenv("NVIM_APPNAME", "isolated-profile")
	t.Setenv("COMMENTRY_PI_TRANSPORT", "")
	t.Setenv("COMMENTRY_AGY_TRANSPORT", "")
	t.Setenv("COMMENTRY_AGY_HOME", filepath.Join(root, "agy-home"))
	return f
}

func fakeAgyClient(t *testing.T, mode string) string {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(t.TempDir(), "agentapi.log")
	t.Setenv("COMMENTRY_AGY_CLIENT", binary)
	t.Setenv("COMMENTRY_TEST_AGENTAPI_LOG", logPath)
	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", mode)
	return logPath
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

func (f *fixture) rexLog(t *testing.T) string {
	t.Helper()
	// #nosec G304 -- Test fixture log in private temp directory.
	raw, err := os.ReadFile(f.file + ".log")
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func fakePiReceiver(t *testing.T, f *fixture) (*atomic.Bool, *atomic.Int32) {
	t.Helper()
	listener, err := net.Listen("unix", pibridge.Socket(f.target.ID))
	if err != nil {
		t.Fatal(err)
	}
	var failDeliver atomic.Bool
	var sent atomic.Int32
	server := &http.Server{ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/deliver" {
			if failDeliver.Load() {
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`{"error":"receiver failure"}`))
				return
			}
			sent.Add(1)
		}
		var body map[string]string
		if r.Body != nil {
			_ = json.NewDecoder(r.Body).Decode(&body)
		}
		mode := body["mode"]
		if mode == "" {
			mode = "queue"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"target": f.target.ID, "session": "pi-session-1", "project": f.project,
			"directory": f.stateDir, "submitted": true, "mode": mode,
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
	return &failDeliver, &sent
}
