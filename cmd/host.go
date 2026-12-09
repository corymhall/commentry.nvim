package cmd

import (
	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/spf13/cobra"
)

func newHost(directory *string) *cobra.Command {
	command := &cobra.Command{
		Use:   "host",
		Short: "Inspect or pin Commentry's Executor origin",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			cfg, err := inbox.ResolveHost("", *directory)
			return emit(command, cfg, err)
		},
	}
	command.AddCommand(newHostSet(directory), newHostUnset(directory))
	return command
}

func newHostSet(directory *string) *cobra.Command {
	return &cobra.Command{
		Use:   "set <origin>",
		Short: "Pin Commentry's Executor origin in local state",
		Args:  emitArgs(cobra.ExactArgs(1)),
		RunE: func(command *cobra.Command, args []string) error {
			cfg, err := inbox.SetHost(*directory, args[0])
			return emit(command, cfg, err)
		},
	}
}

func newHostUnset(directory *string) *cobra.Command {
	return &cobra.Command{
		Use:   "unset",
		Short: "Clear Commentry's pinned Executor origin",
		Args:  emitArgs(cobra.NoArgs),
		RunE: func(command *cobra.Command, _ []string) error {
			cfg, err := inbox.UnsetHost(*directory)
			return emit(command, cfg, err)
		},
	}
}
