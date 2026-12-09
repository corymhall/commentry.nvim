package inbox_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

// TestNormalizeHost validates HTTP(S) origins and rejects invalid forms.
func TestNormalizeHost(t *testing.T) {
	t.Parallel()
	valid := []struct {
		raw  string
		want string
	}{
		{"https://executor.tail59a8de.ts.net", "https://executor.tail59a8de.ts.net"},
		{"  HTTPS://executor.example.com/  ", "https://executor.example.com"},
		{"http://localhost:4789/", "http://localhost:4789"},
		{"https://executor.example.com:8443", "https://executor.example.com:8443"},
	}
	for _, tc := range valid {
		got, err := inbox.NormalizeHost(tc.raw)
		if err != nil || got != tc.want {
			t.Fatalf("NormalizeHost(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"ftp://executor.example.com",
		"executor.example.com",
		"https://",
		"https://user:pass@executor.example.com",
		"https://executor.example.com/mcp",
		"https://executor.example.com?foo=bar",
		"https://executor.example.com?",
		"https://executor.example.com#frag",
		"https://executor.example.com/#",
		"https://executor.example.com extra",
		"https://executor.example.com:",
		"https://executor.example.com:0",
		"https://executor.example.com:70000",
	}
	for _, raw := range invalid {
		if got, err := inbox.NormalizeHost(raw); err == nil {
			t.Fatalf("NormalizeHost(%q) = %q, want error", raw, got)
		}
	}
}

func assertHostConfig(t *testing.T, got inbox.HostConfig, wantHost, wantPinned, wantSource, wantArg string) {
	t.Helper()
	if got.Host != wantHost || got.Pinned != wantPinned || got.Source != wantSource || got.EffectiveArg() != wantArg {
		t.Fatalf("HostConfig = %+v, want host=%q pinned=%q source=%q arg=%q", got, wantHost, wantPinned, wantSource, wantArg)
	}
}

// TestResolveHostPrecedence verifies flag > COMMENTRY_EXECUTOR_HOST > host.json
// > EXECUTOR_HOST > executor_default and checks EffectiveArg.
func TestResolveHostPrecedence(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "")
	t.Setenv("EXECUTOR_HOST", "")

	// Default when nothing is set.
	cfg, err := inbox.ResolveHost("", dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "", "", "executor_default", "")

	// EXECUTOR_HOST is reported for visibility, but EffectiveArg remains empty.
	t.Setenv("EXECUTOR_HOST", "https://global.example.com")
	cfg, err = inbox.ResolveHost("", dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "https://global.example.com", "", "env:EXECUTOR_HOST", "")

	// SetHost pins host.json and overrides EXECUTOR_HOST.
	cfg, err = inbox.SetHost(dir, "https://pinned.example.com/")
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "https://pinned.example.com", "https://pinned.example.com", "file", "https://pinned.example.com")

	// COMMENTRY_EXECUTOR_HOST overrides host.json while preserving Pinned.
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "http://127.0.0.1:4789/")
	cfg, err = inbox.ResolveHost("", dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "http://127.0.0.1:4789", "https://pinned.example.com", "env:COMMENTRY_EXECUTOR_HOST", "http://127.0.0.1:4789")

	// Explicit flag overrides everything.
	cfg, err = inbox.ResolveHost("https://flag.example.com/", dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "https://flag.example.com", "https://pinned.example.com", "flag", "https://flag.example.com")

	// UnsetHost removes host.json and falls back cleanly (also idempotent when missing).
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "")
	cfg, err = inbox.UnsetHost(dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "https://global.example.com", "", "env:EXECUTOR_HOST", "")

	t.Setenv("EXECUTOR_HOST", "")
	cfg, err = inbox.UnsetHost(dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHostConfig(t, cfg, "", "", "executor_default", "")
}

// TestResolveHostRejectsCorruptFile verifies malformed host.json fails cleanly
// when no flag or COMMENTRY_EXECUTOR_HOST override is active.
func TestResolveHostRejectsCorruptFile(t *testing.T) {
	t.Setenv("COMMENTRY_EXECUTOR_HOST", "")
	t.Setenv("EXECUTOR_HOST", "")
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	hostPath := filepath.Join(dir, "host.json")
	if err := os.WriteFile(hostPath, []byte("{bad json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := inbox.ResolveHost("", dir); err == nil || !strings.Contains(err.Error(), "invalid Commentry host file") {
		t.Fatalf("expected invalid host file error, got %v", err)
	}
	if err := os.WriteFile(hostPath, []byte(`{"version":1,"host":"not-a-url"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := inbox.ResolveHost("", dir); err == nil || !strings.Contains(err.Error(), "invalid Commentry host file") {
		t.Fatalf("expected invalid host origin error, got %v", err)
	}

	// Explicit flag and COMMENTRY_EXECUTOR_HOST still recover when host.json is corrupt.
	cfg, err := inbox.ResolveHost("https://flag.example.com", dir)
	if err != nil {
		t.Fatalf("flag override failed with corrupt host.json: %v", err)
	}
	assertHostConfig(t, cfg, "https://flag.example.com", "", "flag", "https://flag.example.com")

	t.Setenv("COMMENTRY_EXECUTOR_HOST", "https://env.example.com")
	cfg, err = inbox.ResolveHost("", dir)
	if err != nil {
		t.Fatalf("env override failed with corrupt host.json: %v", err)
	}
	assertHostConfig(t, cfg, "https://env.example.com", "", "env:COMMENTRY_EXECUTOR_HOST", "https://env.example.com")
}
