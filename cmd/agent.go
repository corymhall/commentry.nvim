package cmd

import (
	"fmt"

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
	attach := &cobra.Command{Use: "attach <target>", Short: "Select an existing Rex agent and deliver pending comments", Args: cobra.ExactArgs(1)}
	var selectOnly bool
	attach.Flags().BoolVar(&selectOnly, "select-only", false, "Select the session without dispatching legacy inbox requests")
	attach.RunE = func(command *cobra.Command, args []string) error {
		a, err := agent.Attach(command.Context(), *directory, project, args[0])
		if err != nil {
			return emit(command, nil, err)
		}
		var sent int
		var dispatchErr error
		if !selectOnly {
			sent, dispatchErr = agent.DispatchOnAttach(command.Context(), *directory, a.Project)
		}
		result := map[string]any{"agent": a, "sent": sent}
		if dispatchErr != nil {
			result["delivery_error"] = dispatchErr.Error()
		}
		return emit(command, result, nil)
	}
	root.AddCommand(list, attach, newAgentDispatch(directory, &project), newAgentBatch(directory, &project), newAgentNotify(directory, &project), newAgentWorkspace(directory, &project))
	for _, action := range []string{"status", "focus", "steer"} {
		root.AddCommand(newAgentControl(action, directory, &project))
	}
	return root
}

func selectedAgent(command *cobra.Command, directory, project string) (inbox.Agent, error) {
	canonical, err := inbox.Project(command.Context(), project)
	if err != nil {
		return inbox.Agent{}, err
	}
	return inbox.Open(directory).Agent(command.Context(), canonical)
}

func newAgentControl(action string, directory, project *string) *cobra.Command {
	command := &cobra.Command{Use: action, Short: action + " the selected existing session", Args: cobra.NoArgs}
	if action == "steer" {
		command.Use += " <thread>"
		command.Args = cobra.ExactArgs(1)
	}
	command.RunE = func(command *cobra.Command, args []string) error {
		if action == "steer" {
			result, err := agent.Steer(command.Context(), *directory, *project, args[0])
			return emit(command, result, err)
		}
		a, err := selectedAgent(command, *directory, *project)
		if err != nil {
			return emit(command, nil, err)
		}
		if action == "status" {
			result, err := agent.Inspect(command.Context(), a)
			return emit(command, result, err)
		}
		return emit(command, a, agent.Focus(command.Context(), a))
	}
	return command
}

func newAgentDispatch(directory, project *string) *cobra.Command {
	var thread, queueID string
	command := &cobra.Command{Use: "dispatch", Short: "Deliver saved work to the selected local agent", Args: cobra.NoArgs}
	command.Flags().StringVar(&thread, "thread", "", "Thread containing the saved request")
	command.Flags().StringVar(&queueID, "queue-id", "", "Saved request ID")
	command.MarkFlagsRequiredTogether("thread", "queue-id")
	command.RunE = func(command *cobra.Command, _ []string) error {
		if command.Flags().Changed("thread") && (thread == "" || queueID == "") {
			return emit(command, nil, fmt.Errorf("targeted delivery requires a thread and saved request ID"))
		}
		sent, err := agent.Dispatch(command.Context(), *directory, *project, thread, queueID)
		return emit(command, map[string]int{"sent": sent}, err)
	}
	return command
}

func newAgentWorkspace(directory, project *string) *cobra.Command {
	var options agent.WorkspaceDelivery
	command := &cobra.Command{Use: "inbox-v2", Short: "Deliver workspace inbox requests through the selected local session", Args: cobra.NoArgs}
	command.Flags().StringVar(&options.Workspace, "workspace", "", "Commentry workspace ID")
	command.Flags().StringVar(&options.ProjectID, "project-id", "", "Bound workspace project ID")
	command.Flags().StringVar(&options.Identity, "identity", "", "Selected workspace membership fingerprint")
	command.Flags().StringVar(&options.Thread, "thread", "", "Thread ID for a single request")
	command.Flags().StringVar(&options.AttemptID, "attempt-id", "", "Observed attempt ID when notifying, handing off, or retrying")
	command.Flags().StringVar(&options.Action, "action", "dispatch", "send, send-all, dispatch, notify, handoff, retry, or resume-claim")
	command.Flags().StringVar(&options.ResumeID, "resume-id", "", "Executor approval ID saved by a paused claim")
	command.Flags().BoolVar(&options.Approve, "approve", false, "Explicitly accept a non-browser claim approval when resuming")
	command.Flags().StringVar(&options.Mode, "mode", "queue", "Queue or steer when sending")
	_ = command.MarkFlagRequired("workspace")
	_ = command.MarkFlagRequired("project-id")
	command.RunE = func(command *cobra.Command, _ []string) error {
		ctx := command.Context()
		canonical, err := inbox.Project(ctx, *project)
		if err != nil {
			return emit(command, nil, err)
		}
		selected, err := inbox.Open(*directory).Agent(ctx, canonical)
		if err != nil {
			return emit(command, nil, err)
		}
		result, err := agent.DeliverWorkspace(ctx, *directory, canonical, selected, options)
		if err != nil {
			result.Failed++
			result.Errors = append(result.Errors, err.Error())
		}
		return emit(command, result, nil)
	}
	return command
}

func newAgentBatch(directory, project *string) *cobra.Command {
	var ids []string
	command := &cobra.Command{Use: "dispatch-batch", Short: "Submit selected pending requests in one native queue message", Args: cobra.NoArgs}
	command.Flags().StringSliceVar(&ids, "queue-id", nil, "Pending request IDs to include")
	_ = command.MarkFlagRequired("queue-id")
	command.RunE = func(command *cobra.Command, _ []string) error {
		sent, err := agent.DispatchBatch(command.Context(), *directory, *project, ids)
		result := map[string]any{"sent": sent}
		if err != nil {
			result["delivery_error"] = err.Error()
		}
		return emit(command, result, nil)
	}
	return command
}
