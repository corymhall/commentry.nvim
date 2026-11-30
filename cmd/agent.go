package cmd

import (
	"github.com/corymhall/commentry.nvim/agent"
	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/spf13/cobra"
)

func newAgent(directory *string) *cobra.Command {
	root := &cobra.Command{Use: "agent", Short: "Connect to an existing Pi or Codex agent in Rex"}
	var project string
	root.PersistentFlags().StringVar(&project, "project", "", "Project directory")
	list := &cobra.Command{Use: "list", Short: "Discover running sessions in this project", Args: cobra.NoArgs}
	list.RunE = func(command *cobra.Command, _ []string) error {
		result, err := agent.Discover(command.Context(), project)
		return emit(command, result, err)
	}
	root.AddCommand(list, newAgentWorkspace(directory, &project), newWorkspaceTarget(directory, &project))
	return root
}

func newAgentWorkspace(directory, project *string) *cobra.Command {
	var options agent.WorkspaceDelivery
	command := &cobra.Command{Use: "inbox-v2", Short: "Deliver workspace inbox requests through the selected local session", Args: cobra.NoArgs}
	workspaceFlags(command, &options)
	command.Flags().StringVar(&options.Thread, "thread", "", "Thread ID for a single request")
	command.Flags().StringVar(&options.AttemptID, "attempt-id", "", "Observed attempt ID when notifying, handing off, or retrying")
	command.Flags().StringVar(&options.Action, "action", "dispatch", "send, send-all, dispatch, notify, handoff, retry, or resume-claim")
	command.Flags().StringVar(&options.ResumeID, "resume-id", "", "Executor approval ID saved by a paused claim")
	command.Flags().BoolVar(&options.Approve, "approve", false, "Explicitly accept a non-browser claim approval when resuming")
	command.Flags().StringVar(&options.Mode, "mode", "queue", "Queue or steer when sending")
	command.RunE = func(command *cobra.Command, _ []string) error {
		ctx := command.Context()
		canonical, err := inbox.Project(ctx, *project)
		if err != nil {
			return emit(command, nil, err)
		}
		result, err := agent.DeliverWorkspace(ctx, *directory, canonical, options)
		if err != nil {
			result.Failed++
			result.Errors = append(result.Errors, err.Error())
		}
		return emit(command, result, nil)
	}
	return command
}
