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

// TestAgyNativeDiscoveryFocusAndDelivery verifies native agy discovery merges
// with a matching Rex pane, focuses via Rex, and delivers via agentapi without
// falling back to terminal paste.
func TestAgyNativeDiscoveryFocusAndDelivery(t *testing.T) {
	f, convID, logPath := setupLinkedAgyRexFixture(t)
	ctx := t.Context()

	discovered, err := DiscoverIn(ctx, f.stateDir, f.project)
	if err != nil || len(discovered.Sessions) != 1 {
		t.Fatalf("expected 1 deduplicated agy session, got %+v err=%v", discovered, err)
	}
	got := discovered.Sessions[0]
	if got.ID != "agy/"+convID || got.Harness != "agy" || got.RexSession != "session" || got.RexBlock != "block" {
		t.Fatalf("unexpected merged agy target: %+v", got)
	}
	if _, err := Select(ctx, f.stateDir, f.project, got.ID); err != nil {
		t.Fatalf("Select failed: %v", err)
	}
	status, err := StatusFor(ctx, f.stateDir, f.project)
	if err != nil || status.State != "working" || status.Transport != "agy-native" || status.Session != convID {
		t.Fatalf("unexpected agy status: %+v err=%v", status, err)
	}
	if _, err := Focus(ctx, f.stateDir, f.project); err != nil {
		t.Fatalf("Focus failed: %v", err)
	}
	assertAgyDeliveryAndNonFallback(t, f, got.ID, convID, logPath)
}

func setupLinkedAgyRexFixture(t *testing.T) (*fixture, string, string) {
	t.Helper()
	f := fakeRex(t)
	convID := "fd53c57a-6e66-407e-89d7-47c977c88142"
	pid := os.Getpid()
	f.native.Agent = rexAgent{
		ID:      fmt.Sprintf("session/block/%d", pid),
		Session: "session",
		Block:   "block",
		Harness: "agy",
		CWD:     f.project,
		Name:    "agy / " + f.project,
		State:   "working",
	}
	f.save(t)
	logPath := fakeAgyClient(t, "ok")
	// #nosec G101 -- Synthetic test fixture value, not a real CSRF token.
	if _, err := agybridge.SaveLink(f.stateDir, agybridge.Link{
		ConversationID: convID,
		Address:        "localhost:49251",
		Token:          "fixture-csrf-value-1234",
		Project:        f.project,
		PID:            pid,
	}); err != nil {
		t.Fatalf("SaveLink failed: %v", err)
	}
	return f, convID, logPath
}

func assertAgyDeliveryAndNonFallback(t *testing.T, f *fixture, targetID, convID, logPath string) {
	t.Helper()
	ctx := t.Context()
	if _, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH",
		Mode:            "queue",
		ExpectedTarget:  targetID,
		ExpectedSession: "00000000-0000-0000-0000-000000000000",
	}); err == nil {
		t.Fatal("expected session mismatch rejection")
	}

	receipt, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{
		Text:            "COMMENTRY_BATCH\n{}",
		Mode:            "queue",
		ExpectedTarget:  targetID,
		ExpectedSession: convID,
	})
	if err != nil || !receipt.Submitted || receipt.Transport != "agy-native" || receipt.Session != convID {
		t.Fatalf("Deliver failed: %+v err=%v", receipt, err)
	}
	if rexLog := f.rexLog(t); strings.Contains(rexLog, "agent_queue") || strings.Contains(rexLog, "agent_steer") {
		t.Fatalf("native agy delivery unexpectedly used Rex paste: %s", rexLog)
	}
	// #nosec G304 -- Test log in private temp directory.
	apiLog, err := os.ReadFile(logPath)
	if err != nil || !strings.Contains(string(apiLog), `"send-message"`) {
		t.Fatalf("expected agentapi send-message call, got %q err=%v", string(apiLog), err)
	}

	t.Setenv("COMMENTRY_TEST_AGENTAPI_MODE", "send-fail")
	if _, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"}); err == nil {
		t.Fatal("expected native send failure")
	}
	if rexLog := f.rexLog(t); strings.Contains(rexLog, "agent_queue") || strings.Contains(rexLog, "agent_steer") {
		t.Fatalf("native agy failure fell back to Rex paste: %s", rexLog)
	}
}

// TestAgyNativeUnlinkedFailsClosedAndSupportsRexOptIn verifies an unlinked Rex
// agy target fails closed on native inspect/deliver and only uses Rex paste
// when COMMENTRY_AGY_TRANSPORT=rex is explicitly set.
func TestAgyNativeUnlinkedFailsClosedAndSupportsRexOptIn(t *testing.T) {
	f := fakeRex(t)
	ctx := t.Context()
	f.native.Agent.Harness = "agy"
	f.target.Harness = "agy"
	f.save(t)
	fakeAgyClient(t, "ok")

	if _, err := Select(ctx, f.stateDir, f.project, f.target.ID); err != nil {
		t.Fatalf("Select failed: %v", err)
	}
	offline, err := StatusFor(ctx, f.stateDir, f.project)
	if err != nil || offline.State != "offline" || offline.Transport != "agy-native" || offline.Session != "" || !strings.Contains(offline.Error, "link-agy") {
		t.Fatalf("expected offline unlinked agy status, got %+v err=%v", offline, err)
	}
	if _, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"}); err == nil {
		t.Fatal("expected unlinked native agy delivery to fail")
	}
	if rexLog := f.rexLog(t); rexLog != "" {
		t.Fatalf("unlinked native agy fell back to Rex paste: %s", rexLog)
	}

	// Explicit Rex opt-in routes to rexHarness.
	t.Setenv("COMMENTRY_AGY_TRANSPORT", "rex")
	rexStatus, err := StatusFor(ctx, f.stateDir, f.project)
	if err != nil || rexStatus.State != "working" || rexStatus.Transport != "rex" {
		t.Fatalf("expected Rex opt-in status, got %+v err=%v", rexStatus, err)
	}
	receipt, err := Deliver(ctx, f.stateDir, f.project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"})
	if err != nil || !receipt.Submitted || receipt.Transport != "rex" {
		t.Fatalf("expected Rex opt-in delivery, got %+v err=%v", receipt, err)
	}
}

// TestAgyNativeWorksWithoutRex verifies linked agy discovery, status, and
// delivery work even when Rex is not installed.
func TestAgyNativeWorksWithoutRex(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	project := filepath.Join(root, "repo")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	convID := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

	t.Setenv("PATH", root)
	t.Setenv("COMMENTRY_AGY_HOME", filepath.Join(root, "agy-home"))
	t.Setenv("COMMENTRY_AGY_TRANSPORT", "")
	fakeAgyClient(t, "ok")

	// #nosec G101 -- Synthetic test fixture value, not a real CSRF token.
	if _, err := agybridge.SaveLink(stateDir, agybridge.Link{
		ConversationID: convID,
		Address:        "127.0.0.1:49251",
		Token:          "fixture-csrf-value-5678",
		Project:        project,
		PID:            os.Getpid(),
	}); err != nil {
		t.Fatalf("SaveLink failed: %v", err)
	}

	ctx := t.Context()
	discovered, err := DiscoverIn(ctx, stateDir, project)
	if err != nil || len(discovered.Sessions) != 1 || discovered.Sessions[0].ID != "agy/"+convID {
		t.Fatalf("expected standalone agy discovery, got %+v err=%v", discovered, err)
	}
	if _, err := Select(ctx, stateDir, project, "agy/"+convID); err != nil {
		t.Fatalf("Select failed: %v", err)
	}
	status, err := StatusFor(ctx, stateDir, project)
	if err != nil || status.State != "ready" || status.Transport != "agy-native" || status.Session != convID {
		t.Fatalf("unexpected standalone agy status: %+v err=%v", status, err)
	}
	receipt, err := Deliver(ctx, stateDir, project, DeliveryRequest{Text: "COMMENTRY_BATCH", Mode: "queue"})
	if err != nil || !receipt.Submitted || receipt.Transport != "agy-native" || receipt.Session != convID {
		t.Fatalf("unexpected standalone agy deliver: %+v err=%v", receipt, err)
	}
	if _, err := Focus(ctx, stateDir, project); err == nil {
		t.Fatal("expected Focus error when native agy target has no Rex pane")
	}
}
