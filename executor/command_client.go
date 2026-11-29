package executor

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"time"
)

// CommandClient reuses the frontend MCP transport for one host command. A
// host without an approval UI keeps the official CLI's resumable one-shot
// path for sign-ins that need interaction or whose mode cannot be determined.
// Transport selection happens before any application call, never after error.
type CommandClient struct {
	fallback Client
	warm     *stdioClient
}

// NewCommandClient selects the transport for a v2 host command.
func NewCommandClient(ctx context.Context, directory string, stderr io.Writer) *CommandClient {
	c := &CommandClient{fallback: Client{Directory: directory}}
	if automaticSignIn(ctx) {
		life, cancel := context.WithCancel(ctx)
		c.warm = &stdioClient{ctx: life, cancel: cancel, stderr: stderr, directory: directory}
	}
	return c
}

func automaticSignIn(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	data, err := exec.CommandContext(ctx, "executor", "whoami").Output()
	var grant struct {
		Mode string `json:"mode"`
	}
	return err == nil && json.Unmarshal(data, &grant) == nil && grant.Mode == "automatic"
}

// Call executes a v2 operation once and decodes its successful result.
func (c *CommandClient) Call(ctx context.Context, tool string, input map[string]any, out any) error {
	if c.warm == nil {
		return c.fallback.Call(ctx, tool, input, out)
	}
	raw, err := c.warm.run(ctx, frontendRequest{Method: "call", Tool: tool, Input: input})
	if err != nil || out == nil {
		return err
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("decode %s; %s: %w", tool, checkBeforeRetry, err)
	}
	return nil
}

// Close releases the command's connection and waits for the bridge to exit.
func (c *CommandClient) Close() {
	if c.warm != nil {
		c.warm.cancel()
		c.warm.work.Wait()
	}
}
