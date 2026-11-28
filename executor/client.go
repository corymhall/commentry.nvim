// Package executor lets local runtime commands call the Commentry MCP tools.
package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// Client uses the host and sign-in selected by the official Executor CLI.
type Client struct {
	Directory string
}

// App is the deployed app slug used in Executor tool paths.
const App = "commentry"

// Call invokes a tool once and surfaces failed or paused executions.
func (c *Client) Call(ctx context.Context, tool string, input, result any) error {
	data, err := json.Marshal(input)
	if err != nil {
		return err
	}
	path := "tools." + App + "." + tool
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	// #nosec G204 -- No shell is used. Tool paths come from this package's callers.
	command := exec.CommandContext(ctx, "executor", "call", path, "--input-file", "-")
	command.Stdin = bytes.NewReader(data)
	if c.Directory != "" {
		command.Env = append(command.Environ(), "COMMENTRY_INBOX_DIR="+c.Directory)
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	raw, commandErr := command.Output()
	if ctx.Err() != nil {
		return fmt.Errorf("inspect the inbox before retrying an interrupted Executor write: %w", ctx.Err())
	}
	var response callResponse
	if err = json.Unmarshal(raw, &response); err != nil {
		if message := strings.TrimSpace(stderr.String()); message != "" {
			return fmt.Errorf("call to Executor %s: %s", tool, message)
		}
		if commandErr != nil {
			return fmt.Errorf("run executor (install the official CLI and put it on PATH): %w", commandErr)
		}
		return fmt.Errorf("inspect the inbox before retrying a write after an invalid Executor response: %w", err)
	}
	return response.decode(path, commandErr, result)
}

type callResponse struct {
	Status    string          `json:"status"`
	RequestID string          `json:"requestId"`
	Error     json.RawMessage `json:"error"`
	Execution struct {
		OK    bool            `json:"ok"`
		Error json.RawMessage `json:"error"`
		Value struct {
			Path  string          `json:"path"`
			OK    bool            `json:"ok"`
			Error json.RawMessage `json:"error"`
			Value json.RawMessage `json:"value"`
		} `json:"value"`
	} `json:"execution"`
}

func (r callResponse) decode(path string, commandErr error, result any) error {
	if r.Status == "approval-required" || r.Status == "input-required" {
		return fmt.Errorf("continue the Executor %s request (%s) with executor resume", r.Status, r.RequestID)
	}
	outcome := r.Execution.Value
	for _, failure := range []json.RawMessage{r.Error, r.Execution.Error, outcome.Error} {
		if len(failure) != 0 && string(failure) != "null" {
			return fmt.Errorf("call to Executor %s: %s", path, errorMessage(failure))
		}
	}
	if commandErr != nil {
		return fmt.Errorf("inspect the inbox before retrying a write after %s exited unexpectedly: %w", path, commandErr)
	}
	if r.Status != "completed" || !r.Execution.OK || !outcome.OK || outcome.Path != path {
		return fmt.Errorf("no successful result for %s (status %q). Inspect the inbox before retrying a write", path, r.Status)
	}
	if result != nil {
		if err := json.Unmarshal(outcome.Value, result); err != nil {
			return fmt.Errorf("inspect the inbox before retrying a write after an invalid %s result: %w", path, err)
		}
	}
	return nil
}

func errorMessage(raw json.RawMessage) string {
	var value struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &value) == nil && value.Message != "" {
		return value.Message
	}
	var message string
	if json.Unmarshal(raw, &message) == nil {
		return message
	}
	return string(raw)
}
