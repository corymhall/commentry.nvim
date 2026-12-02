package agent

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/corymhall/commentry.nvim/agybridge"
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

func fakePiFixture(t *testing.T) *fixture {
	t.Helper()
	f := fakeRex(t)
	f.native.Agent.Harness = "pi"
	f.target.Harness = "pi"
	f.save(t)

	piRoot, err := os.MkdirTemp("/tmp", "commentry-pi-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(piRoot) })
	t.Setenv("COMMENTRY_PI_RUNTIME_DIR", piRoot)

	if _, err := Select(t.Context(), "", f.project, f.target.ID); err != nil {
		t.Fatal(err)
	}
	return f
}

// TestPiNativeDeliveryNeverFallsBackToTerminal verifies that native Pi socket
// errors fail hard without ever invoking Rex terminal paste.
func TestPiNativeDeliveryNeverFallsBackToTerminal(t *testing.T) {
	f := fakePiFixture(t)
	ctx := t.Context()

	// Missing socket must fail without touching Rex agent_queue/agent_steer.
	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"}); err == nil {
		t.Fatal("expected error when Pi native socket is missing")
	}
	if log := f.rexLog(t); log != "" {
		t.Fatalf("native Pi failure fell back to Rex terminal: %s", log)
	}

	// Start a native Pi receiver and verify both success and error non-fallback.
	failDeliver, sent := fakePiReceiver(t, f)
	receipt, err := Deliver(ctx, "", f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "steer",
		ExpectedTarget:  f.target.ID,
		ExpectedSession: "pi-session-1",
	})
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

// TestPiInspectReportsOfflineWhenSocketProbeFails verifies Pi status never
// swallows pibridge probe errors or leaves an unprobed socket looking live.
func TestPiInspectReportsOfflineWhenSocketProbeFails(t *testing.T) {
	f := fakePiFixture(t)
	ctx := t.Context()

	offlineStatus, err := StatusFor(ctx, "", f.project)
	if err != nil || offlineStatus.State != "offline" || offlineStatus.Transport != "pi-native" || offlineStatus.Session != "" || offlineStatus.Error == "" || offlineStatus.Agent == nil || offlineStatus.Agent.ID != f.target.ID {
		t.Fatalf("expected offline Pi status when socket is missing, got: %+v, err=%v", offlineStatus, err)
	}

	fakePiReceiver(t, f)
	onlineStatus, err := StatusFor(ctx, "", f.project)
	if err != nil || onlineStatus.State != "working" || onlineStatus.Transport != "pi-native" || onlineStatus.Session != "pi-session-1" || onlineStatus.Error != "" {
		t.Fatalf("unexpected online Pi status: %+v, err=%v", onlineStatus, err)
	}

	// State directory mismatch fails socket probe and reports offline.
	wrongDir := filepath.Join(t.TempDir(), "other-state")
	if err := saveTarget(ctx, wrongDir, f.project, f.target); err != nil {
		t.Fatal(err)
	}
	mismatchStatus, err := StatusFor(ctx, wrongDir, f.project)
	if err != nil || mismatchStatus.State != "offline" || mismatchStatus.Transport != "pi-native" || mismatchStatus.Session != "" || mismatchStatus.Error == "" {
		t.Fatalf("expected offline Pi status on directory mismatch, got: %+v, err=%v", mismatchStatus, err)
	}
}

// TestPiDeliverRejectsTargetAndSessionMismatch ensures Pi delivery rejects
// target or session mismatches before submitting.
func TestPiDeliverRejectsTargetAndSessionMismatch(t *testing.T) {
	f := fakePiFixture(t)
	_, sent := fakePiReceiver(t, f)
	ctx := t.Context()

	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "steer",
		ExpectedTarget:  "session/block/other",
		ExpectedSession: "pi-session-1",
	}); err == nil || !strings.Contains(err.Error(), "selected target changed") {
		t.Fatalf("expected target mismatch error for Pi delivery, got: %v", err)
	}
	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "steer",
		ExpectedTarget:  f.target.ID,
		ExpectedSession: "pi-session-other",
	}); err == nil || !strings.Contains(err.Error(), "Pi conversation changed") {
		t.Fatalf("expected session mismatch error for Pi delivery, got: %v", err)
	}
	if sent.Load() != 0 {
		t.Fatalf("expected 0 Pi submissions on mismatch, got %d", sent.Load())
	}
	if log := f.rexLog(t); log != "" {
		t.Fatalf("mismatched Pi delivery touched Rex: %s", log)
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

	if state, err := rexSessionState(t.Context(), f.target); err != nil || state != "working" {
		t.Fatalf("original worktree did not match: %q, %v", state, err)
	}
	f.native.Agent.CWD = sibling
	f.save(t)
	if _, err := rexSessionState(t.Context(), f.target); err == nil {
		t.Fatal("managed target was accepted from a sibling worktree")
	}
	discovered, err := Discover(t.Context(), f.project)
	if err != nil {
		t.Fatalf("Discover failed: %v", err)
	}
	if len(discovered.Sessions) != 0 {
		t.Fatalf("Discover returned sibling-worktree sessions: %+v", discovered.Sessions)
	}
}

// TestRexDeliverRejectsTargetAndSessionMismatch ensures Rex delivery verifies
// both ExpectedTarget and ExpectedSession before invoking Rex.
func TestRexDeliverRejectsTargetAndSessionMismatch(t *testing.T) {
	f := fakeRex(t)
	second := rexAgent{
		ID:      "session/block/999",
		Session: "session",
		Block:   "block-2",
		Harness: "codex",
		CWD:     f.project,
		Name:    "Second Codex",
		State:   "idle",
	}
	f.native.Others = []rexAgent{second}
	f.save(t)
	ctx := t.Context()

	if _, err := Select(ctx, "", f.project, second.ID); err != nil {
		t.Fatalf("Select second agent failed: %v", err)
	}

	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "queue",
		ExpectedTarget:  f.target.ID,
		ExpectedSession: f.target.ID,
	}); err == nil || !strings.Contains(err.Error(), "selected target changed") {
		t.Fatalf("expected target mismatch error, got: %v", err)
	}

	if _, err := Deliver(ctx, "", f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "queue",
		ExpectedSession: f.target.ID,
	}); err == nil || !strings.Contains(err.Error(), "selected Rex session changed") {
		t.Fatalf("expected Rex session mismatch error, got: %v", err)
	}

	if log := f.rexLog(t); log != "" {
		t.Fatalf("mismatched Rex delivery sent commands to Rex: %s", log)
	}

	receipt, err := Deliver(ctx, "", f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "queue",
		ExpectedTarget:  second.ID,
		ExpectedSession: second.ID,
	})
	if err != nil || !receipt.Submitted || receipt.Target.ID != second.ID || receipt.Session != second.ID {
		t.Fatalf("matching Rex delivery failed: %+v, %v", receipt, err)
	}
}

func runConcurrentTargets(t *testing.T, count int, fn func(idx int) error) {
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

func assertTargetID(t *testing.T, stateDir, project, wantID string) {
	t.Helper()
	loaded, err := loadTarget(t.Context(), stateDir, project)
	if err != nil {
		t.Fatalf("loadTarget(%s): %v", project, err)
	}
	if wantID == "" {
		if loaded != nil {
			t.Fatalf("expected detached target, got %+v", loaded)
		}
		return
	}
	if loaded == nil || loaded.ID != wantID {
		t.Fatalf("target = %+v, want ID %q", loaded, wantID)
	}
}

// TestConcurrentTargetWritesPreserveAllCheckouts verifies concurrent writes to
// targets.json are serialized and never drop unrelated checkout selections.
func TestConcurrentTargetWritesPreserveAllCheckouts(t *testing.T) {
	t.Parallel()
	stateDir := filepath.Join(t.TempDir(), "state")
	ctx := t.Context()

	const count = 16
	projects := make([]string, count)
	for i := range count {
		projects[i] = t.TempDir()
	}

	runConcurrentTargets(t, count, func(idx int) error {
		return saveTarget(ctx, stateDir, projects[idx], Target{
			ID:      fmt.Sprintf("session/block/%d", idx),
			Harness: "codex",
			Name:    fmt.Sprintf("Agent %d", idx),
		})
	})
	for i, project := range projects {
		assertTargetID(t, stateDir, project, fmt.Sprintf("session/block/%d", i))
	}

	// Concurrent detaches on half of the checkouts must preserve the rest and
	// reject any stale expectedID without clobbering concurrent selections.
	runConcurrentTargets(t, count, func(idx int) error {
		if idx%2 == 0 {
			return clearTarget(ctx, stateDir, projects[idx], fmt.Sprintf("session/block/%d", idx))
		}
		if err := clearTarget(ctx, stateDir, projects[idx], "session/block/stale"); err == nil {
			return fmt.Errorf("detach %d accepted stale expectedID", idx)
		}
		return nil
	})
	for i, project := range projects {
		wantID := ""
		if i%2 != 0 {
			wantID = fmt.Sprintf("session/block/%d", i)
		}
		assertTargetID(t, stateDir, project, wantID)
	}
}

// TestAgyRexBootstrapUpgradesToNativeAndFailsClosed verifies an unlinked Rex
// agy pane bootstraps via Rex with link-agy instructions, upgrades in place to
// agy-native once linked, follows a synced conversation update, never falls
// back after linking, and respects COMMENTRY_AGY_TRANSPORT=rex without
// bootstrap text.
func TestAgyRexBootstrapUpgradesToNativeAndFailsClosed(t *testing.T) {
	f := fakeRex(t)
	ctx := t.Context()
	pid := os.Getpid()
	convID := "11111111-2222-3333-4444-555555555555"
	f.native.Agent = rexAgent{
		ID:      fmt.Sprintf("session/block/%d", pid),
		Session: "session",
		Block:   "block",
		Harness: "agy",
		CWD:     f.project,
		Name:    "agy / " + f.project,
		State:   "idle",
	}
	f.target = Target{ID: f.native.Agent.ID, Harness: "agy", Project: f.project, Name: f.native.Agent.Name, RexSession: "session", RexBlock: "block"}
	f.save(t)
	logPath := fakeAgyClient(t, "ok")

	discovered, err := Discover(ctx, f.project)
	if err != nil || len(discovered.Sessions) != 1 || discovered.Sessions[0].ID != f.target.ID {
		t.Fatalf("expected Rex agy discovery, got %+v err=%v", discovered, err)
	}
	if _, err := Select(ctx, f.stateDir, f.project, f.target.ID); err != nil {
		t.Fatalf("Select failed: %v", err)
	}
	if _, err := Focus(ctx, f.stateDir, f.project); err != nil {
		t.Fatalf("Focus failed: %v", err)
	}
	assertAgyRexBootstrap(t, f, convID)
	assertAgyUpgradesAfterLink(t, f, pid, convID, logPath)
}

func assertAgyRexBootstrap(t *testing.T, f *fixture, convID string) {
	t.Helper()
	ctx := t.Context()
	status, err := StatusFor(ctx, f.stateDir, f.project)
	if err != nil || status.State != "idle" || status.Transport != "rex" || status.Session != f.target.ID {
		t.Fatalf("expected Rex bootstrap status, got %+v err=%v", status, err)
	}
	before := f.rexLog(t)
	if _, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH\n{}",
		Mode:            "queue",
		ExpectedSession: convID,
	}); err == nil {
		t.Fatal("expected unlinked agy to reject native ExpectedSession")
	}
	if f.rexLog(t) != before {
		t.Fatalf("expected no Rex write when native ExpectedSession was missing, got: %s", f.rexLog(t))
	}

	receipt, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH\nNotice body",
		Mode:            "queue",
		ExpectedSession: f.target.ID,
	})
	if err != nil || !receipt.Submitted || receipt.Transport != "rex" {
		t.Fatalf("expected Rex bootstrap delivery, got %+v err=%v", receipt, err)
	}
	if rexLog := f.rexLog(t); !strings.Contains(rexLog, "commentry agent link-agy") {
		t.Fatalf("expected bootstrap link-agy instruction in Rex log, got: %s", rexLog)
	}
}

func assertAgyUpgradesAfterLink(t *testing.T, f *fixture, pid int, convID, logPath string) {
	t.Helper()
	ctx := t.Context()
	// #nosec G101 -- Synthetic test fixture value, not a real CSRF token.
	if _, err := agybridge.SaveLink(f.stateDir, agybridge.Link{
		PID:            pid,
		ConversationID: convID,
		Address:        "localhost:49251",
		Token:          "fixture-csrf-value-upgrade",
		Project:        f.project,
	}); err != nil {
		t.Fatalf("SaveLink failed: %v", err)
	}
	nativeStatus, err := StatusFor(ctx, f.stateDir, f.project)
	if err != nil || nativeStatus.State != "idle" || nativeStatus.Transport != "agy-native" || nativeStatus.Session != convID {
		t.Fatalf("expected automatic upgrade to agy-native, got %+v err=%v", nativeStatus, err)
	}
	if _, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH\nMismatch",
		Mode:            "queue",
		ExpectedSession: "00000000-0000-0000-0000-000000000000",
	}); err == nil {
		t.Fatal("expected session mismatch rejection")
	}
	receipt, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH\nNext",
		Mode:            "queue",
		ExpectedSession: convID,
	})
	if err != nil || !receipt.Submitted || receipt.Transport != "agy-native" || receipt.Session != convID {
		t.Fatalf("expected agy-native delivery after link, got %+v err=%v", receipt, err)
	}
	// #nosec G304 -- Test log in private temp directory.
	if apiLog, err := os.ReadFile(logPath); err != nil || !strings.Contains(string(apiLog), `"send-message"`) {
		t.Fatalf("expected agentapi send-message call, got %q err=%v", string(apiLog), err)
	}
	assertAgyNonFallbackAndRexOptIn(t, f)
}

func assertAgyNonFallbackAndRexOptIn(t *testing.T, f *fixture) {
	t.Helper()
	ctx := t.Context()
	beforeFail := f.rexLog(t)
	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", "send-fail")
	if _, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"}); err == nil {
		t.Fatal("expected native send failure after linking")
	}
	if f.rexLog(t) != beforeFail {
		t.Fatal("linked agy fell back to Rex paste after native send failure")
	}

	t.Setenv("COMMENTRY_AGY_TRANSPORT", "rex")
	rexReceipt, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{Text: "PLAIN_REX_TEXT", Mode: "queue"})
	if err != nil || !rexReceipt.Submitted || rexReceipt.Transport != "rex" {
		t.Fatalf("expected Rex opt-in delivery, got %+v err=%v", rexReceipt, err)
	}
	tail := strings.TrimPrefix(f.rexLog(t), beforeFail)
	if !strings.Contains(tail, "PLAIN_REX_TEXT") || strings.Contains(tail, "commentry agent link-agy") {
		t.Fatalf("expected plain Rex delivery without bootstrap text, got: %s", tail)
	}
}
