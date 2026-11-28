// Command executor simulates the official CLI for isolated editor tests.
package main

import (
	"fmt"
	"os"

	"github.com/corymhall/commentry.nvim/internal/executortest"
)

func main() {
	if err := executortest.Run(os.Args[1:]); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
