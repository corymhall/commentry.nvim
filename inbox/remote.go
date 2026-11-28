package inbox

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/corymhall/commentry.nvim/executor"
)

func callRemote[T any](ctx context.Context, client *executor.Client, tool string, input any) (any, error) {
	var result T
	err := client.Call(ctx, tool, input, &result)
	return result, err
}

// Keep the calls needed by local delivery here. Editors and agents call their
// inbox tools through Executor directly.
func (s *Store) remoteExecute(ctx context.Context, r Request) (any, error) {
	switch r.Action {
	case "list":
		input := struct {
			Project string `json:"project"`
		}{r.Project}
		return callRemote[[]Thread](ctx, s.remote, "list", input)
	case "read":
		return callRemote[Thread](ctx, s.remote, "read", map[string]string{"thread": r.Thread})
	case modeQueue:
		return callRemote[Queued](ctx, s.remote, "rpc", r)
	case "claim":
		var raw json.RawMessage
		if err := s.remote.Call(ctx, "rpc", r, &raw); err != nil {
			return nil, err
		}
		var empty struct {
			Empty bool `json:"empty"`
		}
		if err := json.Unmarshal(raw, &empty); err != nil {
			return nil, err
		}
		if empty.Empty {
			return map[string]bool{"empty": true}, nil
		}
		var result map[string]string
		err := json.Unmarshal(raw, &result)
		return result, err
	case "fail", "handoff":
		return nil, s.remote.Call(ctx, "rpc", r, nil)
	default:
		return nil, fmt.Errorf("local delivery does not support inbox action %q", r.Action)
	}
}
