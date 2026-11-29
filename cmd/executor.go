package cmd

import (
	"github.com/corymhall/commentry.nvim/executor"
	"github.com/spf13/cobra"
)

func newExecutorClient() *cobra.Command {
	return &cobra.Command{
		Use:    "executor-client",
		Short:  "Serve the local Commentry frontend protocol over stdio",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return executor.ServeStdio(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout(), cmd.ErrOrStderr())
		},
	}
}
