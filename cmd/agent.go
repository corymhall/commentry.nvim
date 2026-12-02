package cmd

import (
	"encoding/json"
	"fmt"
	"io"

	"github.com/corymhall/commentry.nvim/agent"
	"github.com/spf13/cobra"
)

const (
	maxDeliveryBytes = 2 * 1024 * 1024
	maxHookBytes     = 64 * 1024
)

func newAgent(directory *string) *cobra.Command {
	var project string
	root := &cobra.Command{
		Use:   "agent",
		Short: "Discover, select, focus, and deliver to local coding agents",
	}
	root.PersistentFlags().StringVar(&project, "project", "", "Checkout directory, defaults to the current directory")
	root.AddCommand(
		newAgentList(&project),
		newAgentStatus(directory, &project),
		newAgentSelect(directory, &project),
		newAgentDetach(directory, &project),
		newAgentFocus(directory, &project),
		newAgentDeliver(directory, &project),
		newAgentLinkAgy(directory, &project),
		newAgentSyncAgyHook(directory),
	)
	return root
}

func newAgentList(project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "Discover live agent sessions in this checkout",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			result, err := agent.Discover(command.Context(), *project)
			return emit(command, result, err)
		},
	}
}

func newAgentStatus(directory, project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Inspect the locally selected agent target for this checkout",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			result, err := agent.StatusFor(command.Context(), *directory, *project)
			return emit(command, result, err)
		},
	}
}

func newAgentSelect(directory, project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "select <id>",
		Short: "Verify a live agent session and select it for this checkout",
		Args:  emitArgs(cobra.ExactArgs(1)),
		RunE: func(command *cobra.Command, args []string) error {
			result, err := agent.Select(command.Context(), *directory, *project, args[0])
			return emit(command, result, err)
		},
	}
}

func newAgentDetach(directory, project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "detach [id]",
		Short: "Clear the locally selected agent target for this checkout",
		Args:  emitArgs(cobra.MaximumNArgs(1)),
		RunE: func(command *cobra.Command, args []string) error {
			expected := ""
			if len(args) == 1 {
				expected = args[0]
			}
			err := agent.Detach(command.Context(), *directory, *project, expected)
			return emit(command, map[string]bool{"detached": true}, err)
		},
	}
}

func newAgentFocus(directory, project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "focus",
		Short: "Focus the locally selected agent's terminal or UI",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			result, err := agent.Focus(command.Context(), *directory, *project)
			return emit(command, result, err)
		},
	}
}

func newAgentDeliver(directory, project *string) *cobra.Command {
	var (
		mode    string
		text    string
		target  string
		session string
	)
	command := &cobra.Command{
		Use:   "deliver",
		Short: "Submit a COMMENTRY_BATCH payload to the selected local agent",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			payload, err := readDeliveryText(command, text)
			if err != nil {
				return emit(command, nil, err)
			}
			req := agent.DeliveryRequest{
				Text:            payload,
				Mode:            mode,
				ExpectedTarget:  target,
				ExpectedSession: session,
			}
			result, err := agent.Deliver(command.Context(), *directory, *project, req)
			return emit(command, result, err)
		},
	}
	command.Flags().StringVar(&mode, "mode", "queue", "Delivery mode: queue or steer")
	command.Flags().StringVar(&text, "text", "", "Notification text (reads stdin when omitted)")
	command.Flags().StringVar(&target, "target", "", "Optional expected local agent target ID")
	command.Flags().StringVar(&session, "session", "", "Optional expected agent session ID")
	return command
}

func newAgentLinkAgy(directory, project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "link-agy",
		Short: "Link the current agy session for native Commentry delivery",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			result, err := agent.LinkAgy(command.Context(), *directory, *project)
			return emit(command, result, err)
		},
	}
}

func newAgentSyncAgyHook(directory *string) *cobra.Command {
	return &cobra.Command{
		Use:   "sync-agy-hook",
		Short: "Sync an already-linked agy session's conversation ID from a hook payload",
		Args:  cobra.NoArgs,
		RunE: func(command *cobra.Command, _ []string) error {
			raw, err := io.ReadAll(io.LimitReader(command.InOrStdin(), maxHookBytes))
			if err == nil && len(raw) > 0 {
				var payload struct {
					ConversationID string `json:"conversationId"`
					CWD            string `json:"cwd"`
				}
				if json.Unmarshal(raw, &payload) == nil && payload.ConversationID != "" {
					_, _ = agent.SyncAgyHook(command.Context(), *directory, payload.ConversationID, payload.CWD)
				}
			}
			_, err = fmt.Fprintln(command.OutOrStdout(), "{}")
			return err
		},
	}
}

func readDeliveryText(command *cobra.Command, text string) (string, error) {
	if text != "" {
		return text, nil
	}
	raw, err := io.ReadAll(io.LimitReader(command.InOrStdin(), maxDeliveryBytes+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxDeliveryBytes {
		return "", fmt.Errorf("delivery text exceeds %d bytes", maxDeliveryBytes)
	}
	return string(raw), nil
}
