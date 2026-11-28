// Package executortest provides the CLI boundary for offline integration tests.
package executortest

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/corymhall/commentry.nvim/inbox"
)

// Run serves one call against an explicitly isolated test database.
func Run(args []string) error {
	const prefix = "tools.commentry."
	if len(args) != 4 || args[0] != "call" || !strings.HasPrefix(args[1], prefix) || args[2] != "--input-file" || args[3] != "-" {
		return fmt.Errorf("unexpected executor invocation: %v", args)
	}
	directory := os.Getenv("COMMENTRY_INBOX_DIR")
	if os.Getenv("COMMENTRY_TEST_EXECUTOR") != "1" || directory == "" {
		return fmt.Errorf("test executor requires an isolated COMMENTRY_INBOX_DIR")
	}
	ctx := context.Background()
	store, err := inbox.OpenLegacy(ctx, directory)
	if err != nil {
		return err
	}
	defer func() { _ = store.Close() }()
	value, err := call(ctx, store, strings.TrimPrefix(args[1], prefix))
	outcome := map[string]any{"path": args[1], "ok": err == nil, "value": value}
	if err != nil {
		outcome["error"] = map[string]string{"message": err.Error()}
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{
		"status":    "completed",
		"execution": map[string]any{"ok": true, "value": outcome},
	})
}

func call(ctx context.Context, store *inbox.Store, tool string) (any, error) {
	decoder := json.NewDecoder(os.Stdin)
	switch tool {
	case "agents.get", "agents.select", "agents.detach":
		var input struct {
			Project  string      `json:"project"`
			Agent    inbox.Agent `json:"agent"`
			Previous string      `json:"previous"`
			Expected string      `json:"expected"`
		}
		if err := decoder.Decode(&input); err != nil {
			return nil, err
		}
		switch tool {
		case "agents.get":
			return store.Agent(ctx, input.Project)
		case "agents.select":
			return map[string]bool{"selected": true}, store.RegisterAgent(ctx, input.Agent, input.Previous)
		default:
			return map[string]bool{"detached": true}, store.DetachAgent(ctx, input.Project, input.Expected)
		}
	case "rpc", "revision", "list", "read", "create", "reply", "finish", "resolve", "readState", "attach", "comparison", "revise", "publish", "changes":
		var request inbox.Request
		if err := decoder.Decode(&request); err != nil {
			return nil, err
		}
		if tool != "rpc" {
			request.Action = tool
		}
		if tool == "readState" {
			request.Action = "read-state"
		}
		return store.Execute(ctx, request)
	default:
		return nil, fmt.Errorf("unsupported test tool %q", tool)
	}
}
