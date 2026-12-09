package cmd

import (
	"github.com/corymhall/commentry.nvim/executor"
	"github.com/spf13/cobra"
)

func newExecutorClient(directory *string) *cobra.Command {
	var host string
	command := &cobra.Command{
		Use:    "executor-client",
		Short:  "Serve the local Commentry frontend protocol over stdio",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return executor.ServeStdioWithOptions(
				cmd.Context(),
				cmd.InOrStdin(),
				cmd.OutOrStdout(),
				cmd.ErrOrStderr(),
				executor.Options{Host: host, Directory: *directory},
			)
		},
	}
	command.Flags().StringVar(&host, "host", "", "Executor origin to pass to executor mcp")
	return command
}
