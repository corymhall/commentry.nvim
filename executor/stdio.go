// Package executor serves the local stdio bridge to Executor MCP tools.
package executor

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// App is the deployed app slug used in Executor tool paths.
const App = "commentry"

const maxFrame = 16 * 1024 * 1024

// The private frontend protocol is one JSON object per line. IDs correlate
// calls and cancellation; prompts have separate IDs because MCP can elicit
// natively, independently of a tool's returned status.
type frontendRequest struct {
	ID       int64             `json:"id"`
	Method   string            `json:"method"`
	Tool     string            `json:"tool"`
	Input    map[string]any    `json:"input"`
	PromptID int64             `json:"prompt_id"`
	Answer   *mcp.ElicitResult `json:"answer"`
}

type frontendMessage struct {
	ID       int64           `json:"id,omitempty"`
	Result   json.RawMessage `json:"result,omitempty"`
	Error    string          `json:"error,omitempty"`
	PromptID int64           `json:"prompt_id,omitempty"`
	Prompt   *executorPrompt `json:"prompt,omitempty"`
	Dismiss  bool            `json:"dismiss,omitempty"`
}

// Options configures optional host and state-directory overrides for
// ServeStdioWithOptions.
type Options struct {
	Host      string
	Directory string
}

type stdioClient struct {
	ctx       context.Context
	cancel    context.CancelFunc
	stderr    io.Writer
	stderrMu  sync.Mutex
	host      string
	directory string
	work      sync.WaitGroup

	output *json.Encoder
	write  sync.Mutex

	mu         sync.Mutex
	bridge     *bridge
	calls      map[int64]context.CancelFunc
	prompts    map[int64]chan *mcp.ElicitResult
	nextPrompt int64
	promptSlot chan struct{}
}

// ServeStdio shares one authenticated Executor MCP session across frontend
// calls. It never repeats a call after a timeout or lost response.
func ServeStdio(ctx context.Context, input io.Reader, output, stderr io.Writer) error {
	return ServeStdioWithOptions(ctx, input, output, stderr, Options{})
}

// ServeStdioWithOptions shares one authenticated Executor MCP session across
// frontend calls using optional explicit host and state-directory settings.
func ServeStdioWithOptions(ctx context.Context, input io.Reader, output, stderr io.Writer, opts Options) error {
	ctx, cancel := context.WithCancel(ctx)
	client := &stdioClient{
		ctx: ctx, cancel: cancel, stderr: stderr, output: json.NewEncoder(output),
		host:       opts.Host,
		directory:  opts.Directory,
		calls:      make(map[int64]context.CancelFunc),
		prompts:    make(map[int64]chan *mcp.ElicitResult),
		promptSlot: make(chan struct{}, 1),
	}
	if closer, ok := input.(io.Closer); ok {
		stop := context.AfterFunc(ctx, func() { _ = closer.Close() })
		defer stop()
	}
	defer func() {
		cancel()
		client.work.Wait()
	}()

	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 4096), maxFrame)
	for scanner.Scan() {
		if ctx.Err() != nil {
			return nil
		}
		var req frontendRequest
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			return fmt.Errorf("invalid Commentry client frame: %w", err)
		}
		if err := client.receive(req); err != nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return nil
	}
	return scanner.Err()
}

func (c *stdioClient) send(msg frontendMessage) error {
	c.write.Lock()
	defer c.write.Unlock()
	if err := c.ctx.Err(); err != nil {
		return err
	}
	if err := c.output.Encode(msg); err != nil {
		c.cancel()
		return err
	}
	return nil
}

func (c *stdioClient) receive(req frontendRequest) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch req.Method {
	case "cancel":
		if cancel := c.calls[req.ID]; cancel != nil {
			cancel()
		}
	case "answer":
		if ready := c.prompts[req.PromptID]; ready != nil && req.Answer != nil {
			switch req.Answer.Action {
			case "accept", "decline", "cancel":
			default:
				return errors.New("invalid Commentry client prompt answer")
			}
			delete(c.prompts, req.PromptID)
			ready <- req.Answer
		}
	case "call":
		if req.ID <= 0 || c.calls[req.ID] != nil {
			return errors.New("invalid or duplicate Commentry client request ID")
		}
		ctx, cancel := context.WithCancel(c.ctx)
		c.calls[req.ID] = cancel
		c.work.Go(func() {
			defer cancel()
			value, err := c.run(ctx, req)
			msg := frontendMessage{ID: req.ID, Result: value}
			if err != nil {
				msg.Error = err.Error()
			}
			c.mu.Lock()
			delete(c.calls, req.ID)
			c.mu.Unlock()
			_ = c.send(msg)
		})
	default:
		return fmt.Errorf("unknown Commentry client method %q", req.Method)
	}
	return nil
}

func validTool(name string) bool {
	for _, prefix := range []string{"inbox.", "threads.", "deliveries."} {
		if rest, ok := strings.CutPrefix(name, prefix); ok {
			return rest != "" && !strings.ContainsAny(rest, " \t\r\n/")
		}
	}
	return false
}

func (c *stdioClient) run(ctx context.Context, req frontendRequest) (json.RawMessage, error) {
	if !validTool(req.Tool) || req.Input == nil {
		return nil, errors.New("expected a Commentry tool in inbox.*, threads.*, or deliveries.* and an input object")
	}
	path := "tools." + App + "." + req.Tool
	args := map[string]any{"calls": map[string]any{"path": path, "input": req.Input}}
	b, err := c.connected(ctx)
	if err != nil {
		return nil, err
	}
	return c.runTool(ctx, b, path, args)
}

func (c *stdioClient) ask(ctx context.Context, prompt executorPrompt) (*mcp.ElicitResult, error) {
	select {
	case c.promptSlot <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.ctx.Done():
		return nil, c.ctx.Err()
	}
	defer func() { <-c.promptSlot }()
	ready := make(chan *mcp.ElicitResult, 1)
	c.mu.Lock()
	c.nextPrompt++
	id := c.nextPrompt
	c.prompts[id] = ready
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.prompts, id)
		c.mu.Unlock()
	}()
	if err := c.send(frontendMessage{PromptID: id, Prompt: &prompt}); err != nil {
		return nil, err
	}
	select {
	case answer := <-ready:
		return answer, nil
	case <-ctx.Done():
		_ = c.send(frontendMessage{PromptID: id, Dismiss: true})
		return nil, ctx.Err()
	case <-c.ctx.Done():
		return nil, c.ctx.Err()
	}
}
