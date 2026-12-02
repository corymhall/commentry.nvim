package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/corymhall/commentry.nvim/agybridge"
)

const (
	agyHarnessName     = "agy"
	agyNativeTransport = "agy-native"
	agyBootstrapLine   = "First, run `commentry agent link-agy` in your shell so future Commentry deliveries reach this agy session natively."
)

// agyHarness delivers directly to agy sessions running in Rex panes through
// agentapi send-message. An unlinked Rex pane bootstraps on its first delivery
// via Rex with a link-agy instruction; once linked, native errors never fall
// back to terminal paste.
type agyHarness struct{}

func (agyHarness) Handles(harnessName string) bool {
	return harnessName == agyHarnessName && os.Getenv("COMMENTRY_AGY_TRANSPORT") != "rex"
}

func (agyHarness) Discover(_ context.Context, _ string) (Discovery, error) {
	// agy sessions running in Rex panes are discovered in a single Rex query
	// by rexHarness with harness="agy".
	return Discovery{}, nil
}

func (agyHarness) Inspect(ctx context.Context, target Target, directory string) (Status, error) {
	rexState, err := rexSessionState(ctx, target)
	if err != nil {
		return agyOfflineStatus(target, err), nil
	}
	link, err := agybridge.LoadLink(directory, rexTargetPID(target.ID))
	if err != nil {
		return agyOfflineStatus(target, err), nil
	}
	// An unlinked Rex agy pane uses Rex for its first bootstrap delivery and
	// upgrades automatically to agy-native once link-agy records its PID.
	if link == nil {
		return Status{Agent: &target, State: rexState, Transport: "rex", Session: target.ID}, nil
	}
	if filepath.Clean(link.Project) != filepath.Clean(target.Project) {
		return agyOfflineStatus(target, fmt.Errorf("linked agy conversation belongs to another checkout; select it again")), nil
	}
	if _, err := agybridge.Probe(ctx, link.Server(), link.ConversationID); err != nil {
		return agyOfflineStatus(target, err), nil
	}
	return Status{
		Agent:     &target,
		State:     rexState,
		Transport: agyNativeTransport,
		Session:   link.ConversationID,
	}, nil
}

func (agyHarness) Focus(ctx context.Context, target Target) error {
	return rexFocus(ctx, target)
}

func (agyHarness) Deliver(ctx context.Context, target Target, req DeliveryRequest) (DeliveryResult, error) {
	if err := validateDeliveryRequest(req); err != nil {
		return DeliveryResult{}, err
	}
	link, err := agybridge.LoadLink(req.Directory, rexTargetPID(target.ID))
	if err != nil {
		return DeliveryResult{}, err
	}
	if link == nil {
		if agybridge.IsConversationID(req.ExpectedSession) {
			return DeliveryResult{}, fmt.Errorf("agy native link unavailable; refresh status before delivering")
		}
		bootstrap := req
		bootstrap.Text = withAgyBootstrap(req.Text)
		return (rexHarness{}).Deliver(ctx, target, bootstrap)
	}
	if _, err := rexSessionState(ctx, target); err != nil {
		return DeliveryResult{}, err
	}
	if filepath.Clean(link.Project) != filepath.Clean(target.Project) {
		return DeliveryResult{}, fmt.Errorf("linked agy conversation belongs to another checkout; select it again")
	}
	if req.ExpectedSession != "" && link.ConversationID != req.ExpectedSession {
		return DeliveryResult{}, fmt.Errorf("the agy conversation changed; refresh status before delivering")
	}
	// Never fall back to terminal paste after a native agy error.
	if err := agybridge.Send(ctx, link.Server(), link.ConversationID, req.Text); err != nil {
		return DeliveryResult{}, err
	}
	return DeliveryResult{
		Target:    target,
		Mode:      req.Mode,
		Transport: agyNativeTransport,
		Session:   link.ConversationID,
		Submitted: true,
	}, nil
}

// LinkAgy saves the current agy process's loopback agentapi hand-over in the
// local Commentry state directory.
func LinkAgy(ctx context.Context, stateDir, project string) (agybridge.LinkSummary, error) {
	link, err := agybridge.LinkFromEnv(ctx, stateDir, project)
	if err != nil {
		return agybridge.LinkSummary{}, err
	}
	return link.Summary(), nil
}

// SyncAgyHook updates the active conversation ID on an already-linked agy
// process from a PreInvocation hook payload.
func SyncAgyHook(ctx context.Context, stateDir, conversationID, cwd string) (bool, error) {
	return agybridge.SyncHookConversation(ctx, stateDir, conversationID, cwd)
}

func agyOfflineStatus(target Target, err error) Status {
	return Status{
		Agent:     &target,
		State:     stateOffline,
		Transport: agyNativeTransport,
		Error:     err.Error(),
	}
}

func withAgyBootstrap(text string) string {
	if rest, ok := strings.CutPrefix(text, "COMMENTRY_BATCH\n"); ok {
		return "COMMENTRY_BATCH\n" + agyBootstrapLine + "\n" + rest
	}
	return agyBootstrapLine + "\n\n" + text
}

func rexTargetPID(id string) int {
	idx := strings.LastIndex(id, "/")
	if idx < 0 || idx+1 >= len(id) {
		return 0
	}
	pid, err := strconv.Atoi(id[idx+1:])
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}
