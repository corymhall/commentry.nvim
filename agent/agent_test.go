package agent

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func assertDetached(t *testing.T, project string) {
	t.Helper()
	status, err := StatusFor(t.Context(), "", project)
	if err != nil || status.State != "detached" || status.Agent != nil {
		t.Fatalf("expected detached status: %+v, %v", status, err)
	}
}

// TestTargetLifecycleAndCodexDelivery exercises pure-local select, status,
// focus, deliver, and detach using targets.json under XDG_STATE_HOME.
func TestTargetLifecycleAndCodexDelivery(t *testing.T) {
	f := fakeRex(t)
	ctx := t.Context()

	assertDetached(t, f.project)
	discovered, err := Discover(ctx, f.project)
	if err != nil || len(discovered.Sessions) != 1 || discovered.Sessions[0].ID != f.target.ID {
		t.Fatalf("unexpected discovery: %+v, %v", discovered, err)
	}
	if _, err := Select(ctx, "", f.project, f.target.ID); err != nil {
		t.Fatalf("Select failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.stateDir, "targets.json")); err != nil {
		t.Fatalf("targets.json not stored in XDG_STATE_HOME/commentry: %v", err)
	}

	// Changing NVIM_APPNAME must still resolve the same target.
	t.Setenv("NVIM_APPNAME", "different-profile")
	status, err := StatusFor(ctx, "", f.project)
	if err != nil || status.State != "working" || status.Transport != "rex" || status.Agent == nil || status.Agent.ID != f.target.ID {
		t.Fatalf("unexpected status: %+v, %v", status, err)
	}

	if _, err := Focus(ctx, "", f.project); err != nil {
		t.Fatalf("Focus failed: %v", err)
	}
	receipt, err := Deliver(ctx, "", f.project, DeliveryRequest{Text: "COMMENTRY_BATCH\n{}", Mode: "queue"})
	if err != nil || !receipt.Submitted || receipt.Transport != "rex" || receipt.Mode != "queue" {
		t.Fatalf("Deliver failed: %+v, %v", receipt, err)
	}
	if log := f.rexLog(t); !strings.Contains(log, `"action":"agent_focus"`) || !strings.Contains(log, `"action":"agent_queue"`) {
		t.Fatalf("expected focus and queue in Rex log, got: %s", log)
	}

	// Detach with mismatched expected ID is rejected.
	if err := Detach(ctx, "", f.project, "wrong/id"); err == nil {
		t.Fatal("accepted detach with mismatched expected ID")
	}
	if err := Detach(ctx, "", f.project, f.target.ID); err != nil {
		t.Fatalf("Detach failed: %v", err)
	}
	assertDetached(t, f.project)
}

// TestPiNativeDeliveryNeverFallsBackToTerminal verifies that native Pi socket
// errors fail hard without ever invoking Rex terminal paste.
func TestPiNativeDeliveryNeverFallsBackToTerminal(t *testing.T) {
	f := fakeRex(t)
	f.native.Agent.Harness = "pi"
	f.target.Harness = "pi"
	f.save(t)
	ctx := t.Context()

	piRoot, err := os.MkdirTemp("/tmp", "commentry-pi-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(piRoot) })
	t.Setenv("COMMENTRY_PI_RUNTIME_DIR", piRoot)

	if _, err := Select(ctx, "", f.project, f.target.ID); err != nil {
		t.Fatal(err)
	}

	// Missing socket must fail without touching Rex agent_queue/agent_steer.
	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"}); err == nil {
		t.Fatal("expected error when Pi native socket is missing")
	}
	if log := f.rexLog(t); log != "" {
		t.Fatalf("native Pi failure fell back to Rex terminal: %s", log)
	}

	// Start a native Pi receiver and verify both success and error non-fallback.
	failDeliver, sent := fakePiReceiver(t, f)
	status, err := StatusFor(ctx, "", f.project)
	if err != nil || status.Transport != "pi-native" || status.Session != "pi-session-1" {
		t.Fatalf("unexpected Pi status: %+v, %v", status, err)
	}

	receipt, err := Deliver(ctx, "", f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "steer", ExpectedSession: "pi-session-1"})
	if err != nil || !receipt.Submitted || receipt.Transport != "pi-native" || receipt.Session != "pi-session-1" || sent.Load() != 1 {
		t.Fatalf("Pi native deliver failed: %+v, err=%v, sent=%d", receipt, err, sent.Load())
	}

	failDeliver.Store(true)
	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"}); err == nil {
		t.Fatal("expected error when Pi receiver rejects delivery")
	}
	if log := f.rexLog(t); log != "" {
		t.Fatalf("native Pi HTTP error fell back to Rex terminal: %s", log)
	}
}

// TestPiExplicitRexTransportOptIn routes Pi through Rex only when opted in.
func TestPiExplicitRexTransportOptIn(t *testing.T) {
	f := fakeRex(t)
	f.native.Agent.Harness = "pi"
	f.target.Harness = "pi"
	f.save(t)
	t.Setenv("COMMENTRY_PI_TRANSPORT", "rex")

	if _, err := Select(t.Context(), "", f.project, f.target.ID); err != nil {
		t.Fatal(err)
	}
	receipt, err := Deliver(t.Context(), "", f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"})
	if err != nil || !receipt.Submitted || receipt.Transport != "rex" {
		t.Fatalf("explicit Rex Pi delivery failed: %+v, %v", receipt, err)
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

	if state, err := rexSessionState(t.Context(), f.target, true); err != nil || state != "working" {
		t.Fatalf("original worktree did not match: %q, %v", state, err)
	}
	f.native.Agent.CWD = sibling
	f.save(t)
	if _, err := rexSessionState(t.Context(), f.target, true); err == nil {
		t.Fatal("managed target was accepted from a sibling worktree")
	}
}
