package agent

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"os"

	"github.com/corymhall/commentry.nvim/executor"
	"github.com/corymhall/commentry.nvim/inbox"
)

func targetAPI(ctx context.Context, directory string, options WorkspaceDelivery) workspaceAPI {
	return workspaceAPI{CommandClient: executor.NewCommandClient(ctx, directory, io.Discard), WorkspaceDelivery: options}
}

func (api workspaceAPI) targetKey(project string) (map[string]any, error) {
	host, err := os.Hostname()
	if err != nil {
		return nil, err
	}
	checkout := "path:" + project
	if api.WorktreeID != "" {
		checkout = "git:" + api.WorktreeID
	}
	key := fmt.Sprintf("%x", sha256.Sum256([]byte(host+"\x00"+checkout)))
	return map[string]any{"project_id": api.ProjectID, "checkout_key": key}, nil
}

// WorkspaceTarget reads the caller's selected Rex process for a checkout.
func WorkspaceTarget(ctx context.Context, directory, project string, options WorkspaceDelivery) (inbox.Agent, error) {
	api := targetAPI(ctx, directory, options)
	defer api.Close()
	return api.selectedTarget(ctx, project)
}

func (api workspaceAPI) selectedTarget(ctx context.Context, project string) (inbox.Agent, error) {
	args, err := api.targetKey(project)
	if err != nil {
		return inbox.Agent{}, err
	}
	var result struct {
		Target inbox.Agent `json:"target"`
	}
	if err := api.call(ctx, "runtime_targets.get", args, &result); err != nil {
		return inbox.Agent{}, err
	}
	if result.Target.ID != "" {
		result.Target.Project = project
	}
	return result.Target, nil
}

// DiscoverWorkspace returns live targets, limiting managed worktrees to their
// own checkout. Explicit project bindings retain existing discovery behavior.
func DiscoverWorkspace(ctx context.Context, project string, options WorkspaceDelivery) (Discovery, error) {
	return discover(ctx, project, options.WorktreeID == "")
}

// SelectWorkspaceTarget verifies a live target and selects it without dispatch.
func SelectWorkspaceTarget(ctx context.Context, directory, project, id string, options WorkspaceDelivery) (inbox.Agent, error) {
	api := targetAPI(ctx, directory, options)
	defer api.Close()
	found, err := DiscoverWorkspace(ctx, project, options)
	if err != nil {
		return inbox.Agent{}, err
	}
	for _, choice := range found.Sessions {
		if choice.ID != id {
			continue
		}
		previous, err := api.selectedTarget(ctx, project)
		if err != nil {
			return inbox.Agent{}, err
		}
		return choice, api.replaceTarget(ctx, project, previous.ID, choice)
	}
	return inbox.Agent{}, fmt.Errorf("session is no longer available in this checkout")
}

// DetachWorkspaceTarget clears only the observed target, keeping work intact.
func DetachWorkspaceTarget(ctx context.Context, directory, project, expected string, options WorkspaceDelivery) error {
	api := targetAPI(ctx, directory, options)
	defer api.Close()
	return api.replaceTarget(ctx, project, expected, inbox.Agent{})
}

func (api workspaceAPI) replaceTarget(ctx context.Context, project, expected string, target inbox.Agent) error {
	args, err := api.targetKey(project)
	if err != nil {
		return err
	}
	if expected != "" {
		args["expected"] = expected
	}
	if target.ID != "" {
		value := map[string]string{"id": target.ID, "harness": target.Harness, "rex_session": target.RexSession, "rex_block": target.RexBlock}
		if target.Name != "" {
			value["name"] = target.Name
		}
		args["target"] = value
	}
	return api.write(ctx, "runtime_targets.replace", args, nil)
}
