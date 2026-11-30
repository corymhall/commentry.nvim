// Package cmd builds Commentry's local command-line interface.
package cmd

import (
	"encoding/json"
	"errors"

	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/spf13/cobra"
)

// NewRootCmd constructs a command tree for local capture and runtime actions.
func NewRootCmd() *cobra.Command {
	var directory string
	root := &cobra.Command{
		Use: "commentry", Short: "Local capture and agent delivery for Commentry",
		SilenceUsage: true, SilenceErrors: true,
		RunE: func(command *cobra.Command, _ []string) error { return command.Help() },
	}
	root.PersistentFlags().StringVar(&directory, "directory", "", "Local Commentry data directory")
	root.AddCommand(newContext(&directory), newScope(&directory), newCapture(&directory), newRex(&directory), newAgent(&directory), newExecutorClient())
	return root
}

func newContext(directory *string) *cobra.Command {
	var project string
	command := &cobra.Command{Use: "context", Short: "Resolve the local project and data directory", Args: cobra.NoArgs}
	command.Flags().StringVar(&project, "project", "", "Project directory, defaults to the current directory")
	command.RunE = func(command *cobra.Command, _ []string) error {
		canonical, err := inbox.Project(command.Context(), project)
		if err != nil {
			return emit(command, nil, err)
		}
		dir, err := resolveDirectory(*directory)
		if err != nil {
			return emit(command, nil, err)
		}
		return emit(command, map[string]string{"project": canonical, "directory": dir}, nil)
	}
	return command
}

func newScope(directory *string) *cobra.Command {
	var project string
	var provision bool
	command := &cobra.Command{Use: "scope", Short: "Resolve the v2 destination of a local checkout", Args: cobra.NoArgs}
	command.Flags().StringVar(&project, "project", "", "Checkout directory, defaults to the current directory")
	command.Flags().BoolVar(&provision, "provision", false, "Create the default workspace if none exists")
	command.RunE = func(command *cobra.Command, _ []string) error {
		checkout, err := inbox.Project(command.Context(), project)
		if err != nil {
			return emit(command, nil, err)
		}
		dir, err := resolveDirectory(*directory)
		if err != nil {
			return emit(command, nil, err)
		}
		scope, err := inbox.ResolveWorkspace(command.Context(), checkout, dir, provision)
		return emit(command, scope, err)
	}
	return command
}

type response struct {
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

func emit(command *cobra.Command, result any, failure error) error {
	output := response{OK: failure == nil, Result: result}
	if failure != nil {
		output.Error = failure.Error()
	}
	if err := json.NewEncoder(command.OutOrStdout()).Encode(output); err != nil {
		return errors.Join(failure, err)
	}
	return failure
}
