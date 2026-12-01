package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/corymhall/commentry.nvim/agybridge"
	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/corymhall/commentry.nvim/rex"
)

const (
	agyHarnessName     = "agy"
	agyNativeTransport = "agy-native"
	agyTargetPrefix    = "agy/"
)

// agyHarness delivers directly to Antigravity sessions via agentapi
// send-message without falling back to Rex terminal paste.
type agyHarness struct{}

func (agyHarness) Handles(harnessName string) bool {
	return harnessName == agyHarnessName && os.Getenv("COMMENTRY_AGY_TRANSPORT") != "rex"
}

func (agyHarness) Discover(ctx context.Context, project, directory string) (Discovery, error) {
	if os.Getenv("COMMENTRY_AGY_TRANSPORT") == "rex" {
		return Discovery{}, nil
	}
	links, err := agybridge.LoadLinksForProject(directory, project)
	if err != nil {
		return Discovery{}, err
	}
	result := Discovery{Sessions: []Target{}, Errors: []string{}}
	for _, link := range links {
		if _, ok := resolveLiveAgyServer(ctx, &link, link.ConversationID); !ok {
			continue
		}
		result.Sessions = append(result.Sessions, Target{
			ID:      agyTargetPrefix + link.ConversationID,
			Project: project,
			Harness: agyHarnessName,
			Name:    agyTargetName(link.ConversationID, project),
		})
	}
	return result, nil
}

func (agyHarness) Inspect(ctx context.Context, target Target, directory string) (Status, error) {
	state := "ready"
	if target.RexSession != "" && target.RexBlock != "" {
		rexState, err := agyRexState(ctx, target)
		if err != nil {
			return agyOfflineStatus(target, err), nil
		}
		state = rexState
	}
	convID, _, err := resolveLiveAgyTarget(ctx, target, directory)
	if err != nil {
		return agyOfflineStatus(target, err), nil
	}
	return Status{
		Agent:     &target,
		State:     state,
		Transport: agyNativeTransport,
		Session:   convID,
	}, nil
}

func (agyHarness) Focus(ctx context.Context, target Target) error {
	if target.RexSession == "" || target.RexBlock == "" {
		return fmt.Errorf("native agy target is not attached to a Rex pane")
	}
	if !strings.HasPrefix(target.ID, agyTargetPrefix) {
		return rexFocus(ctx, target)
	}
	if _, err := agyRexState(ctx, target); err != nil {
		return err
	}
	return rex.Do(ctx, "agent_focus", map[string]string{rexArgTarget: target.RexBlock}, nil)
}

func (agyHarness) Deliver(ctx context.Context, target Target, req DeliveryRequest) (DeliveryResult, error) {
	if err := validateDeliveryRequest(req); err != nil {
		return DeliveryResult{}, err
	}
	if target.RexSession != "" && target.RexBlock != "" {
		if _, err := agyRexState(ctx, target); err != nil {
			return DeliveryResult{}, err
		}
	}
	convID, server, err := resolveCandidateAgyTarget(ctx, target, req.Directory)
	if err != nil {
		return DeliveryResult{}, err
	}
	if req.ExpectedSession != "" && convID != req.ExpectedSession {
		return DeliveryResult{}, fmt.Errorf("the agy conversation changed; refresh status before delivering")
	}
	// Never fall back to terminal paste after a native agy error.
	if err := agybridge.Send(ctx, server, convID, req.Text); err != nil {
		return DeliveryResult{}, err
	}
	return DeliveryResult{
		Target:    target,
		Mode:      req.Mode,
		Transport: agyNativeTransport,
		Session:   convID,
		Submitted: true,
	}, nil
}

// LinkAgy saves the current agy session's loopback agentapi hand-over in the
// local Commentry state directory and optionally selects it for this checkout.
func LinkAgy(ctx context.Context, stateDir, project string, selectTarget bool) (agybridge.LinkSummary, error) {
	link, err := agybridge.LinkFromEnv(ctx, stateDir, project)
	if err != nil {
		return agybridge.LinkSummary{}, err
	}
	summary := link.Summary()
	if !selectTarget {
		return summary, nil
	}
	dir, err := inbox.StateDir(stateDir)
	if err != nil {
		return agybridge.LinkSummary{}, err
	}
	target := Target{
		ID:      agyTargetPrefix + link.ConversationID,
		Project: link.Project,
		Harness: agyHarnessName,
		Name:    agyTargetName(link.ConversationID, link.Project),
	}
	if link.PID > 0 {
		attachMatchingRexPane(ctx, &target, link.Project, link.PID)
	}
	if err := saveTarget(ctx, dir, link.Project, target); err != nil {
		return agybridge.LinkSummary{}, err
	}
	summary.Selected = true
	return summary, nil
}

func agyOfflineStatus(target Target, err error) Status {
	return Status{
		Agent:     &target,
		State:     stateOffline,
		Transport: agyNativeTransport,
		Error:     err.Error(),
	}
}

func agyTargetName(conversationID, project string) string {
	short := conversationID
	if len(short) > 8 {
		short = short[:8]
	}
	return fmt.Sprintf("agy / %s / %s", short, filepath.Base(project))
}

func resolveLiveAgyTarget(ctx context.Context, target Target, directory string) (string, agybridge.Server, error) {
	if convID, ok := strings.CutPrefix(target.ID, agyTargetPrefix); ok {
		return resolveAgyByConversation(ctx, target.Project, directory, convID)
	}
	convID, server, err := resolveAgyByRexPID(target, directory)
	if err != nil {
		return "", agybridge.Server{}, err
	}
	if _, err := agybridge.Probe(ctx, server, convID); err != nil {
		return "", agybridge.Server{}, err
	}
	return convID, server, nil
}

func resolveCandidateAgyTarget(ctx context.Context, target Target, directory string) (string, agybridge.Server, error) {
	if convID, ok := strings.CutPrefix(target.ID, agyTargetPrefix); ok {
		if !agybridge.IsConversationID(convID) {
			return "", agybridge.Server{}, fmt.Errorf("invalid agy target ID %q", convID)
		}
		link, err := agybridge.FindLink(directory, target.Project, convID, 0)
		if err != nil {
			return "", agybridge.Server{}, err
		}
		if link != nil {
			if filepath.Clean(link.Project) != filepath.Clean(target.Project) {
				return "", agybridge.Server{}, fmt.Errorf("linked agy conversation belongs to another checkout; select it again")
			}
			return link.ConversationID, link.Server(), nil
		}
		return resolveAgyByConversation(ctx, target.Project, directory, convID)
	}
	return resolveAgyByRexPID(target, directory)
}

func resolveAgyByRexPID(target Target, directory string) (string, agybridge.Server, error) {
	pid := rexTargetPID(target.ID)
	link, err := agybridge.FindLink(directory, target.Project, "", pid)
	if err != nil {
		return "", agybridge.Server{}, err
	}
	if link == nil {
		return "", agybridge.Server{}, fmt.Errorf("agy native link unavailable; run 'commentry agent link-agy' inside agy or set COMMENTRY_AGY_TRANSPORT=rex")
	}
	if filepath.Clean(link.Project) != filepath.Clean(target.Project) {
		return "", agybridge.Server{}, fmt.Errorf("linked agy conversation belongs to another checkout; select it again")
	}
	return link.ConversationID, link.Server(), nil
}

func resolveAgyByConversation(ctx context.Context, project, directory, convID string) (string, agybridge.Server, error) {
	if !agybridge.IsConversationID(convID) {
		return "", agybridge.Server{}, fmt.Errorf("invalid agy target ID %q", convID)
	}
	link, err := agybridge.FindLink(directory, project, convID, 0)
	if err != nil {
		return "", agybridge.Server{}, err
	}
	if link != nil && filepath.Clean(link.Project) != filepath.Clean(project) {
		return "", agybridge.Server{}, fmt.Errorf("linked agy conversation belongs to another checkout; select it again")
	}
	server, ok := resolveLiveAgyServer(ctx, link, convID)
	if !ok {
		return "", agybridge.Server{}, fmt.Errorf("agy native link unavailable; run 'commentry agent link-agy' inside agy or set COMMENTRY_AGY_TRANSPORT=rex")
	}
	return strings.ToLower(convID), server, nil
}

func resolveLiveAgyServer(ctx context.Context, link *agybridge.Link, convID string) (agybridge.Server, bool) {
	if link != nil {
		srv := link.Server()
		if _, err := agybridge.Probe(ctx, srv, convID); err == nil {
			return srv, true
		}
		if link.Product == "cli" {
			return agybridge.Server{}, false
		}
	}
	for _, hub := range agybridge.LoadHubs(agybridge.HomeDir()) {
		if _, err := agybridge.Probe(ctx, hub, convID); err == nil {
			return hub, true
		}
	}
	return agybridge.Server{}, false
}

func agyRexState(ctx context.Context, target Target) (string, error) {
	if !strings.HasPrefix(target.ID, agyTargetPrefix) {
		return rexSessionState(ctx, target)
	}
	var current rexAgent
	if err := rex.Do(ctx, "agent_get", map[string]string{rexArgTarget: target.RexBlock}, &current); err != nil {
		return "", err
	}
	project, err := inbox.Project(ctx, current.CWD)
	if err != nil {
		return "", err
	}
	if current.CWD == "" || current.Session != target.RexSession || current.Block != target.RexBlock || current.Harness != target.Harness || project != target.Project {
		return "", fmt.Errorf("selected Rex agent changed; select it again")
	}
	return current.State, nil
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

func attachMatchingRexPane(ctx context.Context, target *Target, project string, pid int) {
	found, err := (rexHarness{}).Discover(ctx, project, "")
	if err != nil {
		return
	}
	for _, session := range found.Sessions {
		if session.Harness == agyHarnessName && rexTargetPID(session.ID) == pid {
			target.RexSession = session.RexSession
			target.RexBlock = session.RexBlock
			return
		}
	}
}

func mergeLinkedAgyWithRex(directory, project string, combined *Discovery, candidate Target) bool {
	if candidate.Harness != agyHarnessName || strings.HasPrefix(candidate.ID, agyTargetPrefix) {
		return false
	}
	pid := rexTargetPID(candidate.ID)
	if pid <= 0 {
		return false
	}
	link, err := agybridge.FindLink(directory, project, "", pid)
	if err != nil || link == nil {
		return false
	}
	linkedID := agyTargetPrefix + link.ConversationID
	for i := range combined.Sessions {
		if combined.Sessions[i].ID == linkedID {
			combined.Sessions[i].RexSession = candidate.RexSession
			combined.Sessions[i].RexBlock = candidate.RexBlock
			return true
		}
	}
	return false
}
