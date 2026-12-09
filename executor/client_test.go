package executor

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

func assertReplyValue(t *testing.T, path, rawJSON, failure string) {
	t.Helper()
	var response executorReply
	if err := json.Unmarshal([]byte(rawJSON), &response); err != nil {
		t.Fatal(err)
	}
	raw, err := response.value(path)
	if failure != "" {
		if err == nil || !strings.Contains(err.Error(), failure) {
			t.Fatalf("expected %q, got %v", failure, err)
		}
		return
	}
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var result int
	if err = json.Unmarshal(raw, &result); err != nil || result != 7 {
		t.Fatalf("result=%d, error=%v", result, err)
	}
}

// TestReplyValue checks execution and tool result decoding independently.
func TestReplyValue(t *testing.T) {
	t.Parallel()
	const path = "tools.commentry.threads.read_state"
	for _, tc := range []struct {
		name, response, failure string
	}{
		{"success", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":true,"value":7}}}`, ""},
		{"login", `{"error":{"code":"NotSignedIn","message":"run executor login"}}`, "run executor login"},
		{"execution failure", `{"status":"completed","execution":{"ok":false,"error":{"message":"execution failed"}}}`, "execution failed"},
		{"conflicting error", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":true,"value":7,"error":"inconsistent result"}}}`, "inconsistent result"},
		{"operation failure", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":false,"error":{"message":"operation failed"}}}}`, "operation failed"},
		{"mismatched path", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.other.threads.read_state","ok":true,"value":7}}}`, "no successful result"},
		{"non-completed", `{"status":"failed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":true,"value":7}}}`, "no successful result"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			assertReplyValue(t, path, tc.response, tc.failure)
		})
	}
}

// TestValidTool accepts only unversioned inbox, threads, and deliveries tools.
func TestValidTool(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		tool string
		want bool
	}{
		{"inbox.sync", true},
		{"inbox.thread", true},
		{"inbox.locations", true},
		{"inbox.changes", true},
		{"threads.create", true},
		{"threads.edit_draft", true},
		{"deliveries.send", true},
		{"deliveries.finish", true},
		{"v2.inbox.sync", false},
		{"v2.threads.create", false},
		{"v2.requests.send", false},
		{"inbox.", false},
		{"threads.", false},
		{"deliveries.", false},
		{"other.tool", false},
		{"", false},
		{"inbox.sync/extra", false},
		{"inbox.sync bad", false},
	} {
		t.Run(tc.tool, func(t *testing.T) {
			t.Parallel()
			if got := validTool(tc.tool); got != tc.want {
				t.Fatalf("validTool(%q) = %v, want %v", tc.tool, got, tc.want)
			}
		})
	}
}

// TestServeStdioValidation verifies framing and tool namespace validation.
func TestServeStdioValidation(t *testing.T) {
	t.Parallel()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var stderr bytes.Buffer
	done := make(chan error, 1)
	go func() {
		defer func() { _ = outW.Close() }()
		done <- ServeStdio(t.Context(), inR, outW, &stderr)
	}()

	frames := strings.Join([]string{
		`{"id":1,"method":"call","tool":"v2.inbox.sync","input":{}}`,
		`{"id":2,"method":"call","tool":"other.tool","input":{}}`,
		`{"id":3,"method":"call","tool":"inbox.sync"}`,
		`{"id":4,"method":"cancel"}`,
	}, "\n") + "\n"
	go func() {
		_, _ = io.WriteString(inW, frames)
	}()

	got := map[int64]string{}
	dec := json.NewDecoder(outR)
	for len(got) < 3 {
		var msg frontendMessage
		if err := dec.Decode(&msg); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		got[msg.ID] = msg.Error
	}
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeStdio failed: %v", err)
	}
	for _, id := range []int64{1, 2, 3} {
		if !strings.Contains(got[id], "inbox.*, threads.*, or deliveries.*") {
			t.Fatalf("request %d error = %q, want namespace validation error", id, got[id])
		}
	}
}

// TestServeStdioProtocolErrors rejects malformed frames and unknown methods.
func TestServeStdioProtocolErrors(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, frame, want string
	}{
		{"invalid json", "{not json}\n", "invalid Commentry client frame"},
		{"unknown method", `{"id":1,"method":"bogus"}` + "\n", "unknown Commentry client method"},
		{"zero id", `{"id":0,"method":"call","tool":"inbox.sync","input":{}}` + "\n", "invalid or duplicate"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var out, stderr bytes.Buffer
			err := ServeStdio(t.Context(), strings.NewReader(tc.frame), &out, &stderr)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want substring %q", err, tc.want)
			}
		})
	}
}

// TestMakePrompt infers approval vs input prompt kind and sorts field names.
func TestMakePrompt(t *testing.T) {
	t.Parallel()
	approval := makePrompt("", nil, "")
	if approval.Kind != "approval" || approval.Message == "" || len(approval.Fields) != 0 {
		t.Fatalf("unexpected approval prompt: %+v", approval)
	}
	schema := map[string]any{"properties": map[string]any{"zeta": map[string]any{}, "alpha": map[string]any{}}}
	input := makePrompt("Provide values", schema, "")
	if input.Kind != "input" || strings.Join(input.Fields, ",") != "alpha,zeta" {
		t.Fatalf("unexpected input prompt: %+v", input)
	}
}

func installFakeExecutor(t *testing.T, script string) string {
	t.Helper()
	binDir := t.TempDir()
	path := filepath.Join(binDir, "executor")
	// #nosec G306 -- test fixture script must be executable.
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return binDir
}

const fakeMCPExecutorScript = `#!/bin/sh
set -eu
if [ -n "${EXECUTOR_ARGS_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$EXECUTOR_ARGS_LOG"
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}}\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[],"structuredContent":{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.inbox.locations","ok":true,"value":{"args":"%s"}}}}}}\n' "$id" "$*"
      ;;
  esac
done
`

func callOnce(t *testing.T, opts Options) string {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var stderr bytes.Buffer
	done := make(chan error, 1)
	go func() {
		defer func() { _ = outW.Close() }()
		done <- ServeStdioWithOptions(t.Context(), inR, outW, &stderr, opts)
	}()

	args := sendLocationsCall(t, inW, json.NewDecoder(outR), 1)
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeStdioWithOptions failed: %v", err)
	}
	return args
}

func sendLocationsCall(t *testing.T, inW io.Writer, dec *json.Decoder, id int64) string {
	t.Helper()
	frame, err := json.Marshal(frontendRequest{ID: id, Method: "call", Tool: "inbox.locations", Input: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inW.Write(append(frame, '\n')); err != nil {
		t.Fatal(err)
	}
	var msg frontendMessage
	if err := dec.Decode(&msg); err != nil {
		t.Fatalf("decode response %d: %v", id, err)
	}
	if msg.Error != "" {
		t.Fatalf("call %d error: %s", id, msg.Error)
	}
	var res struct {
		Args string `json:"args"`
	}
	if err := json.Unmarshal(msg.Result, &res); err != nil {
		t.Fatal(err)
	}
	return res.Args
}

// TestServeStdioHostResolution verifies host precedence and clean fallback to
// plain `mcp` when only EXECUTOR_HOST is set.
func TestServeStdioHostResolution(t *testing.T) {
	installFakeExecutor(t, fakeMCPExecutorScript)
	stateDir := filepath.Join(t.TempDir(), "state")
	t.Setenv("COMMENTRY_INBOX_DIR", stateDir)
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "")
	t.Setenv("EXECUTOR_HOST", "https://global.example.com")

	// EXECUTOR_HOST alone does not pass --host; executor resolves it natively.
	if got := callOnce(t, Options{Directory: stateDir}); got != "mcp" {
		t.Fatalf("default args = %q, want %q", got, "mcp")
	}

	// host.json passes --host.
	if _, err := inbox.SetHost(stateDir, "https://file.example.com"); err != nil {
		t.Fatal(err)
	}
	if got := callOnce(t, Options{Directory: stateDir}); got != "mcp --host https://file.example.com" {
		t.Fatalf("file args = %q, want file host", got)
	}

	// COMMENTRY_EXECUTOR_HOST overrides host.json.
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "https://env.example.com")
	if got := callOnce(t, Options{Directory: stateDir}); got != "mcp --host https://env.example.com" {
		t.Fatalf("env args = %q, want env host", got)
	}

	// Explicit Options.Host overrides COMMENTRY_EXECUTOR_HOST.
	if got := callOnce(t, Options{Host: "https://flag.example.com", Directory: stateDir}); got != "mcp --host https://flag.example.com" {
		t.Fatalf("flag args = %q, want flag host", got)
	}
}

// TestServeStdioReloadsHostFile verifies modifying host.json during an active
// session causes the next call to reconnect to the new host.
func TestServeStdioReloadsHostFile(t *testing.T) {
	installFakeExecutor(t, fakeMCPExecutorScript)
	stateDir := filepath.Join(t.TempDir(), "state")
	t.Setenv("COMMENTRY_INBOX_DIR", stateDir)
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "")
	if _, err := inbox.SetHost(stateDir, "https://file.example.com"); err != nil {
		t.Fatal(err)
	}
	argsLog := filepath.Join(t.TempDir(), "args.log")
	t.Setenv("EXECUTOR_ARGS_LOG", argsLog)
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var stderr bytes.Buffer
	done := make(chan error, 1)
	go func() {
		defer func() { _ = outW.Close() }()
		done <- ServeStdioWithOptions(t.Context(), inR, outW, &stderr, Options{Directory: stateDir})
	}()

	dec := json.NewDecoder(outR)
	if got := sendLocationsCall(t, inW, dec, 1); got != "mcp --host https://file.example.com" {
		t.Fatalf("first session call args = %q", got)
	}
	if _, err := inbox.SetHost(stateDir, "https://updated.example.com"); err != nil {
		t.Fatal(err)
	}
	if got := sendLocationsCall(t, inW, dec, 2); got != "mcp --host https://updated.example.com" {
		t.Fatalf("second session call args = %q", got)
	}
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeStdioWithOptions failed: %v", err)
	}
	// #nosec G304 -- argsLog is created inside t.TempDir().
	rawLog, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawLog)), "\n")
	wantLines := []string{
		"mcp --host https://file.example.com",
		"mcp --host https://updated.example.com",
	}
	if !slices.Equal(lines, wantLines) {
		t.Fatalf("executor invocations = %v, want %v", lines, wantLines)
	}
}

// TestServeStdioAuthErrorSurfacesStderr verifies startup auth failures report
// the readable stderr error instead of raw JSON-RPC unmarshal noise.
func TestServeStdioAuthErrorSurfacesStderr(t *testing.T) {
	installFakeExecutor(t, `#!/bin/sh
printf '{"error":{"code":"NotSignedIn","status":401,"message":"Not signed in to https://executor.example.com for tools."}}\n'
printf 'Error: Not signed in to https://executor.example.com for tools. Run executor login --host https://executor.example.com.\n' >&2
printf 'Code: NotSignedIn (HTTP 401)\n' >&2
printf 'This CLI (v2.0.0-beta.79) is out of date; the latest is v2.0.0-beta.83. Run: executor upgrade\n' >&2
exit 1
`)
	stateDir := filepath.Join(t.TempDir(), "state")
	t.Setenv("COMMENTRY_INBOX_DIR", stateDir)
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "https://executor.example.com")

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var stderr bytes.Buffer
	done := make(chan error, 1)
	go func() {
		defer func() { _ = outW.Close() }()
		done <- ServeStdioWithOptions(t.Context(), inR, outW, &stderr, Options{Directory: stateDir})
	}()
	go func() {
		_, _ = io.WriteString(inW, `{"id":1,"method":"call","tool":"inbox.locations","input":{}}`+"\n")
	}()
	var msg frontendMessage
	if err := json.NewDecoder(outR).Decode(&msg); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeStdioWithOptions failed: %v", err)
	}
	if !strings.Contains(msg.Error, "https://executor.example.com") || !strings.Contains(msg.Error, "Not signed in") {
		t.Fatalf("expected readable auth error, got %q", msg.Error)
	}
	if strings.Contains(msg.Error, "WireError") || strings.Contains(msg.Error, "This CLI (") {
		t.Fatalf("unexpected raw jsonrpc/update banner in error: %q", msg.Error)
	}
}
