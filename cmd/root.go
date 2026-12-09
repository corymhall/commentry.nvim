// Package cmd builds Commentry's local command-line interface.
package cmd

import (
	"encoding/json"
	"errors"

	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/spf13/cobra"
)

// NewRootCmd constructs the pure-local Commentry CLI command tree.
func NewRootCmd() *cobra.Command {
	var directory string
	root := &cobra.Command{
		Use:           "commentry",
		Short:         "Pure-local checkout scope, agent delivery, and Executor bridge for Commentry",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE:          func(command *cobra.Command, _ []string) error { return command.Help() },
	}
	root.PersistentFlags().StringVar(&directory, "directory", "", "Local Commentry state directory (defaults to $COMMENTRY_INBOX_DIR or $XDG_STATE_HOME/commentry)")
	root.SetFlagErrorFunc(func(command *cobra.Command, err error) error {
		if command.Name() == "executor-client" {
			return err
		}
		return emit(command, nil, err)
	})
	root.AddCommand(newScope(&directory), newHost(&directory), newAgent(&directory), newExecutorClient(&directory))
	return root
}

func newScope(directory *string) *cobra.Command {
	var project string
	command := &cobra.Command{
		Use:   "scope",
		Short: "Resolve pure-local checkout keys, state directory, and overrides",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			scope, err := inbox.ResolveScope(command.Context(), project, *directory)
			return emit(command, scope, err)
		},
	}
	command.PersistentFlags().StringVar(&project, "project", "", "Checkout directory, defaults to the current directory")
	command.AddCommand(newScopeBind(directory, &project), newScopeUnbind(directory, &project))
	return command
}

func newScopeBind(directory, project *string) *cobra.Command {
	var override inbox.ProjectOverride
	command := &cobra.Command{
		Use:   "bind",
		Short: "Persist an explicit project override for this checkout",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			scope, err := inbox.BindScope(command.Context(), *project, *directory, override)
			return emit(command, scope, err)
		},
	}
	command.Flags().StringVar(&override.ProjectID, "project-id", "", "Explicit remote project ID to bind")
	command.Flags().StringVar(&override.WorktreeID, "worktree-id", "", "Optional explicit remote worktree ID")
	command.Flags().StringVar(&override.Name, "name", "", "Optional display label for the bound project")
	return command
}

func newScopeUnbind(directory, project *string) *cobra.Command {
	return &cobra.Command{
		Use:   "unbind",
		Short: "Remove any explicit project override for this checkout",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			scope, err := inbox.UnbindScope(command.Context(), *project, *directory)
			return emit(command, scope, err)
		},
	}
}

type response struct {
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

func emit(command *cobra.Command, result any, failure error) error {
	output := response{OK: failure == nil}
	if failure != nil {
		output.Error = failure.Error()
	} else {
		output.Result = result
	}
	if err := json.NewEncoder(command.OutOrStdout()).Encode(output); err != nil {
		return errors.Join(failure, err)
	}
	return failure
}

func emitArgs(validate cobra.PositionalArgs) cobra.PositionalArgs {
	return func(command *cobra.Command, args []string) error {
		if err := validate(command, args); err != nil {
			return emit(command, nil, err)
		}
		return nil
	}
}
