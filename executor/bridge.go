package executor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os/exec"
	"slices"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const bridgeTimeout = 35 * time.Second

const checkBeforeRetry = "inspect the inbox before retrying a write"

type bridge struct {
	ready   chan struct{}
	life    context.Context
	stop    context.CancelFunc
	session *mcp.ClientSession
	err     error
}

func (c *stdioClient) connected(ctx context.Context) (*bridge, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	b := c.bridge
	if b == nil {
		life, stop := context.WithCancel(c.ctx)
		b = &bridge{ready: make(chan struct{}), life: life, stop: stop}
		c.bridge = b
		c.work.Go(func() { c.connect(b) })
	}
	c.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-b.ready:
		return b, b.err
	}
}

func (c *stdioClient) forget(b *bridge) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.bridge == b {
		c.bridge = nil
	}
}

func (c *stdioClient) connect(b *bridge) {
	defer b.stop()
	options := &mcp.ClientOptions{Capabilities: &mcp.ClientCapabilities{}, MultiRoundTrip: &mcp.MultiRoundTripOptions{Disabled: true}}
	if c.promptSlot != nil {
		options.ElicitationHandler = func(ctx context.Context, req *mcp.ElicitRequest) (*mcp.ElicitResult, error) {
			if req.Params.Mode == "url" {
				return nil, errors.New("native URL elicitation is not supported; use browser approvals")
			}
			return c.ask(ctx, makePrompt(req.Params.Message, req.Params.RequestedSchema, ""))
		}
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "commentry", Version: "1"}, options)
	ctx, cancel := context.WithTimeout(c.ctx, bridgeTimeout)
	// The SDK closes stdin and waits for Executor before terminating it.
	command := exec.CommandContext(ctx, "executor", "mcp")
	command.Cancel = nil
	command.Stderr = c.stderr
	if c.directory != "" {
		command.Env = append(command.Environ(), "COMMENTRY_INBOX_DIR="+c.directory)
	}
	transport := &mcp.CommandTransport{Command: command, TerminateDuration: 300 * time.Millisecond}
	b.session, b.err = client.Connect(ctx, transport, &mcp.ClientSessionOptions{ProtocolVersion: "2025-06-18"})
	cancel()
	if b.err != nil {
		b.err = fmt.Errorf("start Executor MCP (install the official executor CLI and sign in): %w", b.err)
		c.forget(b)
		close(b.ready)
		return
	}
	close(b.ready)
	stop := context.AfterFunc(c.ctx, func() { _ = b.session.Close() })
	defer stop()
	_ = b.session.Wait()
	c.forget(b)
}

type executorPrompt struct {
	Kind        string   `json:"kind"`
	Message     string   `json:"message"`
	Fields      []string `json:"fields"`
	ApprovalURL string   `json:"approvalUrl,omitempty"`
}

func makePrompt(message string, schema any, kind string) executorPrompt {
	spec, _ := schema.(map[string]any)
	fields, _ := spec["properties"].(map[string]any)
	names := slices.Sorted(maps.Keys(fields))
	if kind == "" {
		kind = "approval"
		if len(names) != 0 {
			kind = "input"
		}
	}
	if message == "" {
		message = "Executor needs a decision to continue."
	}
	return executorPrompt{Kind: kind, Message: message, Fields: append([]string{}, names...)}
}

type executorReply struct {
	Status      string          `json:"status"`
	RequestID   string          `json:"requestId"`
	ApprovalURL string          `json:"approvalUrl"`
	Elicitation map[string]any  `json:"elicitation"`
	Error       json.RawMessage `json:"error"`
	Execution   struct {
		OK    bool            `json:"ok"`
		Value json.RawMessage `json:"value"`
		Error json.RawMessage `json:"error"`
	} `json:"execution"`
}

func (r executorReply) value(path string) (json.RawMessage, error) {
	if r.Status != "completed" || !r.Execution.OK || len(r.Execution.Value) == 0 {
		return nil, resultError("request did not complete in Executor; "+checkBeforeRetry, r.Error, r.Execution.Error)
	}
	var outcome struct {
		Path  string          `json:"path"`
		OK    bool            `json:"ok"`
		Value json.RawMessage `json:"value"`
		Error json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal(r.Execution.Value, &outcome); err != nil || outcome.Path != path {
		return nil, errors.New("invalid Executor result; " + checkBeforeRetry)
	}
	if !outcome.OK || len(outcome.Value) == 0 {
		return nil, resultError("tool failed in Executor; "+checkBeforeRetry, outcome.Error)
	}
	return outcome.Value, nil
}

func resultError(fallback string, failures ...json.RawMessage) error {
	for _, failure := range failures {
		if len(failure) != 0 && string(failure) != "null" {
			return errors.New(errorMessage(failure))
		}
	}
	return errors.New(fallback)
}

func requestTool(ctx context.Context, session *mcp.ClientSession, name string, args map[string]any) (executorReply, error) {
	var reply executorReply
	if err := ctx.Err(); err != nil {
		return reply, err
	}
	ctx, cancel := context.WithTimeout(ctx, bridgeTimeout)
	defer cancel()
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		return reply, err
	}
	var text string
	for _, item := range result.Content {
		if content, ok := item.(*mcp.TextContent); ok {
			text = content.Text
			break
		}
	}
	if result.IsError {
		if text != "" {
			return reply, errors.New(text)
		}
		return reply, errors.New("MCP tool failed in Executor")
	}
	raw := []byte(text)
	if result.StructuredContent != nil {
		raw, err = json.Marshal(result.StructuredContent)
	}
	if err != nil || json.Unmarshal(raw, &reply) != nil {
		return reply, errors.New("invalid Executor result; " + checkBeforeRetry)
	}
	return reply, nil
}

func (c *stdioClient) runTool(ctx context.Context, b *bridge, path string, args map[string]any) (json.RawMessage, error) {
	name := "call"
	for {
		r, err := requestTool(ctx, b.session, name, args)
		if err != nil {
			switch {
			case errors.Is(err, mcp.ErrConnectionClosed), errors.Is(err, io.EOF),
				errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.ErrClosedPipe):
				c.forget(b)
				return nil, fmt.Errorf("connection to Executor MCP disconnected; %s: %w", checkBeforeRetry, err)
			case errors.Is(err, context.DeadlineExceeded):
				return nil, fmt.Errorf("call to Executor MCP timed out; %s: %w", checkBeforeRetry, err)
			}
			return nil, err
		}
		var kind string
		switch r.Status {
		case "approval-required":
			kind = "approval"
		case "input-required":
			kind = "input"
		default:
			return r.value(path)
		}
		args, err = c.resumeArgs(ctx, b, r, kind)
		if err != nil {
			return nil, err
		}
		name = "resume"
	}
}

func (c *stdioClient) resumeArgs(ctx context.Context, b *bridge, r executorReply, kind string) (map[string]any, error) {
	if r.RequestID == "" {
		return nil, errors.New("pause in Executor did not identify a request")
	}
	if c.promptSlot == nil {
		return nil, fmt.Errorf("request %s paused in Executor; inspect it before retrying the host command", r.RequestID)
	}
	params := r.Elicitation
	if nested, ok := params["params"].(map[string]any); ok {
		params = nested
	}
	message, _ := params["message"].(string)
	prompt := makePrompt(message, params["requestedSchema"], kind)
	prompt.ApprovalURL = r.ApprovalURL
	askCtx, stopPrompt := context.WithCancel(ctx)
	defer stopPrompt()
	stop := context.AfterFunc(b.life, stopPrompt)
	defer stop()
	answer, err := c.ask(askCtx, prompt)
	if err != nil {
		return nil, fmt.Errorf("request %s is paused in Executor: %w", r.RequestID, err)
	}
	args := map[string]any{"requestId": r.RequestID}
	if prompt.ApprovalURL == "" {
		args["response"] = answer
	} else if answer.Action != "accept" {
		return nil, fmt.Errorf("request %s is still pending in Executor; check it in the browser before retrying", r.RequestID)
	}
	return args, nil
}
