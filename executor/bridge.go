package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const bridgeTimeout = 35 * time.Second

const maxStartupStderr = 4096

const checkBeforeRetry = "inspect the inbox before retrying a write"

type bridge struct {
	host    string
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
	cfg, err := inbox.ResolveHost(c.host, c.directory)
	if err != nil {
		return nil, err
	}
	targetHost := cfg.EffectiveArg()
	var old *bridge
	c.mu.Lock()
	if c.bridge != nil && c.bridge.host != targetHost {
		old = c.bridge
		c.bridge = nil
	}
	b := c.bridge
	if b == nil {
		life, stop := context.WithCancel(c.ctx)
		b = &bridge{host: targetHost, ready: make(chan struct{}), life: life, stop: stop}
		c.bridge = b
		c.work.Go(func() { c.connect(b) })
	}
	c.mu.Unlock()
	if old != nil {
		old.stop()
	}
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
	ctx, cancel := context.WithTimeout(b.life, bridgeTimeout)
	args := []string{"mcp"}
	if b.host != "" {
		args = append(args, "--host", b.host)
	}
	capture := newStartupCapture(c.stderr, &c.stderrMu)
	// The SDK closes stdin and waits for Executor before terminating it.
	// #nosec G204 -- executable is fixed ("executor") and host is validated as an HTTP(S) origin.
	command := exec.CommandContext(ctx, "executor", args...)
	command.Cancel = nil
	command.Stderr = capture
	transport := &mcp.CommandTransport{Command: command, TerminateDuration: 300 * time.Millisecond}
	b.session, b.err = client.Connect(ctx, transport, &mcp.ClientSessionOptions{ProtocolVersion: "2025-06-18"})
	capture.stop()
	cancel()
	if b.err != nil {
		b.err = formatConnectError(b.host, capture.String(), b.err)
		c.forget(b)
		close(b.ready)
		return
	}
	close(b.ready)
	stop := context.AfterFunc(b.life, func() { _ = b.session.Close() })
	defer stop()
	_ = b.session.Wait()
	c.forget(b)
}

type startupCapture struct {
	mu     sync.Mutex
	active bool
	buf    bytes.Buffer
	tee    io.Writer
	teeMu  *sync.Mutex
}

func newStartupCapture(tee io.Writer, teeMu *sync.Mutex) *startupCapture {
	return &startupCapture{active: true, tee: tee, teeMu: teeMu}
}

func (s *startupCapture) Write(p []byte) (int, error) {
	s.mu.Lock()
	if s.active && s.buf.Len() < maxStartupStderr {
		limit := min(len(p), maxStartupStderr-s.buf.Len())
		_, _ = s.buf.Write(p[:limit])
	}
	tee, teeMu := s.tee, s.teeMu
	s.mu.Unlock()
	if tee != nil {
		if teeMu != nil {
			teeMu.Lock()
			defer teeMu.Unlock()
		}
		return tee.Write(p)
	}
	return len(p), nil
}

func (s *startupCapture) stop() {
	s.mu.Lock()
	s.active = false
	s.mu.Unlock()
}

func (s *startupCapture) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.String()
}

func startupErrorDetail(raw string) string {
	var nonEmpty []string
	var kept []string
	for line := range strings.SplitSeq(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		nonEmpty = append(nonEmpty, trimmed)
		if !strings.HasPrefix(trimmed, "This CLI (") {
			kept = append(kept, trimmed)
		}
	}
	if len(kept) > 0 {
		return strings.Join(kept, " ")
	}
	return strings.Join(nonEmpty, " ")
}

func formatConnectError(host, stderr string, err error) error {
	target := ""
	if host != "" {
		target = " (" + host + ")"
	}
	if detail := startupErrorDetail(stderr); detail != "" {
		return fmt.Errorf("start Executor MCP%s: %s", target, detail)
	}
	return fmt.Errorf("start Executor MCP%s (install the official executor CLI and sign in): %w", target, err)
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
		Error json.RawMessage `json:"error"`
		Value struct {
			Path  string          `json:"path"`
			OK    bool            `json:"ok"`
			Value json.RawMessage `json:"value"`
			Error json.RawMessage `json:"error"`
		} `json:"value"`
	} `json:"execution"`
}

func (r executorReply) value(path string) (json.RawMessage, error) {
	outcome := r.Execution.Value
	for _, failure := range []json.RawMessage{r.Error, r.Execution.Error, outcome.Error} {
		if len(failure) != 0 && string(failure) != "null" {
			return nil, fmt.Errorf("call to Executor %s: %s", path, errorMessage(failure))
		}
	}
	if r.Status != "completed" || !r.Execution.OK || !outcome.OK || outcome.Path != path || len(outcome.Value) == 0 {
		return nil, fmt.Errorf("no successful result for %s (status %q); %s", path, r.Status, checkBeforeRetry)
	}
	return outcome.Value, nil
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
