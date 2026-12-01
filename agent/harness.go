// Package agent discovers local coding agents, stores per-worktree target
// selections, and delivers notification payloads without calling Executor.
package agent

import (
	"context"
	"fmt"
	"strings"
)

// Target identifies a local coding agent session selected for a checkout.
type Target struct {
	ID         string `json:"id"`
	Project    string `json:"project"`
	Harness    string `json:"harness"`
	Name       string `json:"name,omitempty"`
	RexSession string `json:"rex_session,omitempty"`
	RexBlock   string `json:"rex_block,omitempty"`
}

// Discovery includes usable sessions and availability errors from each harness.
type Discovery struct {
	Sessions []Target `json:"sessions"`
	Errors   []string `json:"errors"`
}

// Status reports the selected target without sending input or starting it.
type Status struct {
	Agent     *Target `json:"agent,omitempty"`
	State     string  `json:"state"`
	Transport string  `json:"transport,omitempty"`
	Session   string  `json:"session,omitempty"`
	Error     string  `json:"error,omitempty"`
}

// DeliveryRequest specifies a pure-local notification delivery payload.
type DeliveryRequest struct {
	Directory       string
	Text            string
	Mode            string
	ExpectedSession string
}

// DeliveryResult confirms a local submission to the selected target.
type DeliveryResult struct {
	Target    Target `json:"target"`
	Mode      string `json:"mode"`
	Transport string `json:"transport"`
	Session   string `json:"session,omitempty"`
	Submitted bool   `json:"submitted"`
}

// Harness abstracts discovery, liveness checks, focusing, and message delivery
// for a coding agent runtime (such as Pi, Codex via Rex, or a future agy
// adapter implemented in its own file).
type Harness interface {
	Handles(harnessName string) bool
	Discover(ctx context.Context, project string, exactCheckout bool) (Discovery, error)
	Inspect(ctx context.Context, target Target, directory string, exactCheckout bool) (Status, error)
	Focus(ctx context.Context, target Target, exactCheckout bool) error
	Deliver(ctx context.Context, target Target, req DeliveryRequest) (DeliveryResult, error)
}

func defaultHarnesses() []Harness {
	// Register specialized adapters before the generic Rex terminal adapter so
	// future harnesses (e.g., agy) plug in by adding one file and one entry.
	return []Harness{
		piHarness{},
		rexHarness{},
	}
}

func selectHarness(harnesses []Harness, name string) (Harness, error) {
	for _, h := range harnesses {
		if h.Handles(name) {
			return h, nil
		}
	}
	return nil, fmt.Errorf("unsupported agent harness %q", name)
}

func validateDeliveryRequest(req DeliveryRequest) error {
	if req.Mode != "queue" && req.Mode != "steer" {
		return fmt.Errorf("unknown delivery mode %q; expected queue or steer", req.Mode)
	}
	if strings.TrimSpace(req.Text) == "" {
		return fmt.Errorf("delivery text must not be empty")
	}
	return nil
}
