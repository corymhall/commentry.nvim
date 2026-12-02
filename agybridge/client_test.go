package agybridge

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const testConvID = "fd53c57a-6e66-407e-89d7-47c977c88142"

// TestMain supplies a fake agentapi subprocess when invoked by tests.
func TestMain(m *testing.M) {
	if mode := os.Getenv("COMMENTRY_TEST_AGENTAPI_MODE"); mode != "" {
		if err := fakeAgentAPI(mode); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func fakeAgentAPI(mode string) error {
	logPath := os.Getenv("COMMENTRY_TEST_AGENTAPI_LOG")
	if logPath != "" {
		// #nosec G304 G703 -- Private test fixture log path controlled by parent test.
		file, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		entry := map[string]any{
			"args":  os.Args[1:],
			"addr":  os.Getenv("ANTIGRAVITY_LS_ADDRESS"),
			"token": os.Getenv("ANTIGRAVITY_CSRF_TOKEN"),
		}
		_ = json.NewEncoder(file).Encode(entry)
		_ = file.Close()
	}
	if len(os.Args) < 2 {
		return fmt.Errorf("missing agentapi command")
	}
	switch os.Args[1] {
	case "get-conversation-metadata":
		if mode == "not-found" {
			return fmt.Errorf("NotFound: trajectory not found for token %s", os.Getenv("ANTIGRAVITY_CSRF_TOKEN"))
		}
		_, _ = fmt.Fprintf(os.Stdout, `{"response":{"conversationMetadata":{"metadata":{"rootConversationId":%q,"workspaceUris":["file:///project"]}}}}`+"\n", os.Args[2])
		return nil
	case "send-message":
		if mode == "send-fail" {
			return fmt.Errorf("connection refused token=%s", os.Getenv("ANTIGRAVITY_CSRF_TOKEN"))
		}
		if mode == "send-missing-receipt" {
			_, _ = fmt.Fprintln(os.Stdout, `{"response":{}}`)
			return nil
		}
		_, _ = fmt.Fprintln(os.Stdout, `{"response":{"sendMessage":{}}}`)
		return nil
	default:
		return fmt.Errorf("unexpected agentapi subcommand %q", os.Args[1])
	}
}

// TestValidators checks conversation ID, loopback address, and token bounds.
func TestValidators(t *testing.T) {
	t.Parallel()
	assertConversationIDValidation(t)
	assertLoopbackAddressValidation(t)
	assertTokenValidation(t)
}

func assertConversationIDValidation(t *testing.T) {
	t.Helper()
	if !IsConversationID(testConvID) || !IsConversationID(strings.ToUpper(testConvID)) {
		t.Fatal("expected valid UUID conversation ID")
	}
	for _, bad := range []string{"", "not-a-uuid", "../escape", testConvID + "0"} {
		if IsConversationID(bad) {
			t.Fatalf("expected invalid conversation ID for %q", bad)
		}
	}
}

func assertLoopbackAddressValidation(t *testing.T) {
	t.Helper()
	if addr, ok := LoopbackAddress("http://localhost:54321/"); !ok || addr != "localhost:54321" {
		t.Fatalf("expected normalized localhost address, got %q ok=%v", addr, ok)
	}
	if addr, ok := LoopbackAddress("[::1]:8080"); !ok || addr != "[::1]:8080" {
		t.Fatalf("expected normalized ipv6 loopback, got %q ok=%v", addr, ok)
	}
	for _, bad := range []string{"example.com:443", "0.0.0.0:1234", "localhost:0", "localhost:99999", "not-a-host"} {
		if addr, ok := LoopbackAddress(bad); ok {
			t.Fatalf("expected non-loopback or bad address rejected, got %q for %q", addr, bad)
		}
	}
}

func assertTokenValidation(t *testing.T) {
	t.Helper()
	if !IsToken("fixture-csrf-value-1234") {
		t.Fatal("expected valid token")
	}
	for _, bad := range []string{"short", "has space token", "has\nnewline"} {
		if IsToken(bad) {
			t.Fatalf("expected invalid token for %q", bad)
		}
	}
}

// TestLinkSaveLoadPermissionsAndPrune checks 0700/0600 permissions, PID-keyed
// lookup, and dead-PID pruning.
func TestLinkSaveLoadPermissionsAndPrune(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	project := filepath.Join(t.TempDir(), "repo")
	pid := os.Getpid()
	deadPID := 99999999

	// #nosec G101 -- Synthetic test fixture value, not a real CSRF token.
	if _, err := SaveLink(stateDir, Link{
		PID:            deadPID,
		ConversationID: "11111111-2222-3333-4444-555555555555",
		Address:        "localhost:49252",
		Token:          "fixture-csrf-value-dead",
		Project:        project,
	}); err != nil {
		t.Fatalf("SaveLink dead failed: %v", err)
	}

	// #nosec G101 -- Synthetic test fixture value, not a real CSRF token.
	saved, err := SaveLink(stateDir, Link{
		PID:            pid,
		ConversationID: strings.ToUpper(testConvID),
		Address:        "http://127.0.0.1:49251/",
		Token:          "fixture-csrf-value-live",
		Project:        project,
	})
	if err != nil {
		t.Fatalf("SaveLink failed: %v", err)
	}
	if saved.ConversationID != testConvID || saved.Address != "127.0.0.1:49251" || saved.PID != pid {
		t.Fatalf("unexpected saved link: %+v", saved)
	}
	assertPerm(t, LinksDir(stateDir), 0o700)
	assertPerm(t, filepath.Join(LinksDir(stateDir), strconv.Itoa(pid)+".json"), 0o600)

	if _, err := os.Stat(filepath.Join(LinksDir(stateDir), strconv.Itoa(deadPID)+".json")); !os.IsNotExist(err) {
		t.Fatalf("expected dead link to be pruned, stat err=%v", err)
	}
	loaded, err := LoadLink(stateDir, pid)
	if err != nil || loaded == nil || loaded.ConversationID != testConvID {
		t.Fatalf("LoadLink failed: %+v err=%v", loaded, err)
	}
}

func assertPerm(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != want {
		t.Fatalf("expected %04o on %s, got %v err=%v", want, path, info, err)
	}
}

// TestLinkFromEnvAndSyncHook checks print-run rejection, env linking, and
// PreInvocation conversation updates without touching unlinked processes.
func TestLinkFromEnvAndSyncHook(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	project := t.TempDir()
	pid := os.Getpid()
	ancestors := func() []Ancestor { return []Ancestor{{PID: pid, Args: []string{"/Users/test/.local/bin/agy"}}} }
	// #nosec G101 -- Synthetic test fixture value, not a real CSRF token.
	env := map[string]string{
		"ANTIGRAVITY_CONVERSATION_ID": testConvID,
		"ANTIGRAVITY_LS_ADDRESS":      "localhost:55000",
		"ANTIGRAVITY_CSRF_TOKEN":      "fixture-csrf-value-1234",
	}
	getenv := func(k string) string { return env[k] }

	// Unlinked process is a no-op for the hook.
	if updated, err := syncHookWith(t.Context(), stateDir, testConvID, project, ancestors); err != nil || updated {
		t.Fatalf("expected unlinked hook no-op, got updated=%v err=%v", updated, err)
	}

	// Print runs are rejected.
	if _, err := linkFromEnvWith(t.Context(), stateDir, project, getenv, func() []Ancestor {
		return []Ancestor{{PID: pid, Args: []string{"/usr/local/bin/agy", "-p", "hello"}}}
	}); err == nil || !strings.Contains(err.Error(), "print") {
		t.Fatalf("expected print run rejection, got %v", err)
	}

	link, err := linkFromEnvWith(t.Context(), stateDir, project, getenv, ancestors)
	if err != nil || link.PID != pid || link.ConversationID != testConvID {
		t.Fatalf("expected linked agy session, got %+v err=%v", link, err)
	}

	// Switching to a new conversation inside the same agy PID updates the link in place.
	nextConv := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	updated, err := syncHookWith(t.Context(), stateDir, nextConv, project, ancestors)
	if err != nil || !updated {
		t.Fatalf("expected hook conversation update, got updated=%v err=%v", updated, err)
	}
	loaded, err := LoadLink(stateDir, pid)
	if err != nil || loaded == nil || loaded.ConversationID != nextConv || loaded.Address != "localhost:55000" {
		t.Fatalf("unexpected synced link: %+v err=%v", loaded, err)
	}
	// Repeating the same conversation ID is a no-op.
	if updatedAgain, err := syncHookWith(t.Context(), stateDir, nextConv, project, ancestors); err != nil || updatedAgain {
		t.Fatalf("expected idempotent hook no-op, got updated=%v err=%v", updatedAgain, err)
	}
}

// TestProbeAndSendWithFakeAgentAPI checks probe-before-send, receipt checks,
// and CSRF token scrubbing on failure.
func TestProbeAndSendWithFakeAgentAPI(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(t.TempDir(), "agentapi.log")
	t.Setenv("COMMENTRY_AGY_CLIENT", binary)
	t.Setenv("COMMENTRY_TEST_AGENTAPI_LOG", logPath)
	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", "ok")

	csrfFixture := "fixture-csrf-scrub-token"
	srv := Server{Address: "localhost:51234", Token: csrfFixture}

	meta, err := Probe(t.Context(), srv, testConvID)
	if err != nil || meta.RootConversationID != testConvID || len(meta.WorkspaceURIs) != 1 {
		t.Fatalf("Probe failed: %+v err=%v", meta, err)
	}
	if err := Send(t.Context(), srv, testConvID, "COMMENTRY_BATCH\n{}"); err != nil {
		t.Fatalf("Send failed: %v", err)
	}

	// #nosec G304 -- Test log in private temp directory.
	rawLog, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawLog)), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 calls (probe, send-probe, send-message), got %d:\n%s", len(lines), rawLog)
	}
	if !strings.Contains(lines[1], `"get-conversation-metadata"`) || !strings.Contains(lines[2], `"send-message"`) {
		t.Fatalf("Send must probe before send-message:\n%s", rawLog)
	}

	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", "not-found")
	if err := Send(t.Context(), srv, testConvID, "hello"); err == nil || strings.Contains(err.Error(), csrfFixture) {
		t.Fatalf("expected scrubbed error on not-found, got: %v", err)
	}
	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", "send-fail")
	if err := Send(t.Context(), srv, testConvID, "hello"); err == nil || strings.Contains(err.Error(), csrfFixture) {
		t.Fatalf("expected scrubbed error on send-fail, got: %v", err)
	}
	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", "send-missing-receipt")
	if err := Send(t.Context(), srv, testConvID, "hello"); err == nil || !strings.Contains(err.Error(), "missing sendMessage receipt") {
		t.Fatalf("expected missing receipt error, got: %v", err)
	}
}
