package agent

import (
	"context"
	"fmt"

	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/corymhall/commentry.nvim/rex"
)

type rexAgent struct {
	ID      string `json:"id"`
	Session string `json:"session"`
	Block   string `json:"block"`
	Harness string `json:"harness"`
	Name    string `json:"name"`
	CWD     string `json:"cwd"`
	State   string `json:"state"`
}

// rexHarness discovers and controls terminal agents managed by Rex actions.
type rexHarness struct{}

func (rexHarness) Handles(harnessName string) bool {
	return harnessName != ""
}

func (rexHarness) Discover(ctx context.Context, project, _ string) (Discovery, error) {
	var found struct {
		Agents []rexAgent `json:"agents"`
		Errors []string   `json:"errors"`
	}
	if err := rex.Do(ctx, "agent_list", map[string]any{}, &found); err != nil {
		return Discovery{}, err
	}
	result := Discovery{Sessions: []Target{}, Errors: append([]string{}, found.Errors...)}
	for _, item := range found.Agents {
		if item.CWD == "" {
			continue
		}
		root, err := inbox.Project(ctx, item.CWD)
		if err != nil || root != project {
			continue
		}
		result.Sessions = append(result.Sessions, Target{
			ID:         item.ID,
			Project:    project,
			Harness:    item.Harness,
			Name:       item.Name,
			RexSession: item.Session,
			RexBlock:   item.Block,
		})
	}
	return result, nil
}

func (rexHarness) Inspect(ctx context.Context, target Target, _ string) (Status, error) {
	state, err := rexSessionState(ctx, target)
	if err != nil {
		return Status{Agent: &target, State: stateOffline, Transport: "rex", Error: err.Error()}, nil
	}
	return Status{Agent: &target, State: state, Transport: "rex", Session: target.ID}, nil
}

func (rexHarness) Focus(ctx context.Context, target Target) error {
	return rexFocus(ctx, target)
}

func (rexHarness) Deliver(ctx context.Context, target Target, req DeliveryRequest) (DeliveryResult, error) {
	if err := validateDeliveryRequest(req); err != nil {
		return DeliveryResult{}, err
	}
	if req.ExpectedSession != "" && target.ID != req.ExpectedSession {
		return DeliveryResult{}, fmt.Errorf("selected Rex session changed (%s != %s); refresh status before delivering", target.ID, req.ExpectedSession)
	}
	if _, err := rexSessionState(ctx, target); err != nil {
		return DeliveryResult{}, err
	}
	var receipt struct {
		Target    string `json:"target"`
		Mode      string `json:"mode"`
		Submitted bool   `json:"submitted"`
	}
	if err := rex.Do(ctx, "agent_"+req.Mode, map[string]string{rexArgTarget: target.ID, "text": req.Text}, &receipt); err != nil {
		return DeliveryResult{}, err
	}
	if !receipt.Submitted || receipt.Target != target.ID || receipt.Mode != req.Mode {
		return DeliveryResult{}, fmt.Errorf("submission receipt from Rex is missing or mismatched; inspect before retrying")
	}
	return DeliveryResult{
		Target:    target,
		Mode:      req.Mode,
		Transport: "rex",
		Session:   target.ID,
		Submitted: true,
	}, nil
}

func rexFocus(ctx context.Context, target Target) error {
	if _, err := rexSessionState(ctx, target); err != nil {
		return err
	}
	return rex.Do(ctx, "agent_focus", map[string]string{rexArgTarget: target.ID}, nil)
}

func rexSessionState(ctx context.Context, target Target) (string, error) {
	var current rexAgent
	if err := rex.Do(ctx, "agent_get", map[string]string{rexArgTarget: target.ID}, &current); err != nil {
		return "", err
	}
	project, err := inbox.Project(ctx, current.CWD)
	if err != nil {
		return "", err
	}
	if current.CWD == "" || current.ID != target.ID || current.Session != target.RexSession || current.Block != target.RexBlock || current.Harness != target.Harness {
		return "", fmt.Errorf("selected Rex agent changed; select it again")
	}
	// Managed worktrees must not deliver to a sibling, even if the same
	// process and pane are still running there.
	if project != target.Project {
		return "", fmt.Errorf("selected Rex agent changed; select it again")
	}
	return current.State, nil
}
