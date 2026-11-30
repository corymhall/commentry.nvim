package cmd

import (
	"fmt"

	"github.com/corymhall/commentry.nvim/agent"
	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/spf13/cobra"
)

func workspaceFlags(command *cobra.Command, options *agent.WorkspaceDelivery) {
	command.Flags().StringVar(&options.Workspace, "workspace", "", "Commentry workspace ID")
	command.Flags().StringVar(&options.ProjectID, "project-id", "", "Bound workspace project ID")
	command.Flags().StringVar(&options.WorktreeID, "worktree-id", "", "Bound worktree ID, when applicable")
	command.Flags().StringVar(&options.Identity, "identity", "", "Selected workspace membership fingerprint")
	_ = command.MarkFlagRequired("workspace")
	_ = command.MarkFlagRequired("project-id")
}

func newWorkspaceTarget(directory, project *string) *cobra.Command {
	var options agent.WorkspaceDelivery
	command := &cobra.Command{
		Use: "workspace-target <list|select|status|focus|detach> [target]", Short: "Manage the selected local runtime for a workspace checkout",
		Args: func(command *cobra.Command, args []string) error {
			if err := cobra.RangeArgs(1, 2)(command, args); err != nil {
				return err
			}
			switch args[0] {
			case "select", "detach":
				return cobra.ExactArgs(2)(command, args)
			case "list", "status", "focus":
				return cobra.ExactArgs(1)(command, args)
			default:
				return fmt.Errorf("unknown workspace target action %q", args[0])
			}
		},
	}
	workspaceFlags(command, &options)
	command.RunE = func(command *cobra.Command, args []string) error {
		ctx := command.Context()
		checkout, err := inbox.Project(ctx, *project)
		if err != nil {
			return emit(command, nil, err)
		}
		switch args[0] {
		case "list":
			result, err := agent.DiscoverWorkspace(ctx, checkout, options)
			return emit(command, result, err)
		case "select":
			result, err := agent.SelectWorkspaceTarget(ctx, *directory, checkout, args[1], options)
			return emit(command, result, err)
		case "detach":
			return emit(command, true, agent.DetachWorkspaceTarget(ctx, *directory, checkout, args[1], options))
		default:
			selected, err := agent.WorkspaceTarget(ctx, *directory, checkout, options)
			if err != nil {
				return emit(command, nil, err)
			}
			if args[0] == "focus" {
				return emit(command, selected, agent.Focus(ctx, selected, options.WorktreeID != ""))
			}
			result, err := agent.Inspect(ctx, selected, options.WorktreeID != "")
			return emit(command, result, err)
		}
	}
	return command
}
