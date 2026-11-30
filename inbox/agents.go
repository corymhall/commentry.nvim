package inbox

import "context"

// Agent identifies an existing session selected for a project's deliveries.
type Agent struct {
	ID         string `json:"id"`
	Project    string `json:"project"`
	Harness    string `json:"harness"`
	Name       string `json:"name,omitempty"`
	RexSession string `json:"rex_session,omitempty"`
	RexBlock   string `json:"rex_block,omitempty"`
}

// Agent returns a project's selection, including an offline session.
func (s *Store) Agent(ctx context.Context, project string) (Agent, error) {
	var a Agent
	err := s.remote.Call(ctx, "agents.get", map[string]string{"project": project}, &a)
	return a, err
}

// RegisterAgent replaces only the selection observed by its caller. Changing
// the selection never cancels work already delivered to another session.
func (s *Store) RegisterAgent(ctx context.Context, a Agent, previous string) error {
	return s.remote.Call(ctx, "agents.select", map[string]any{"agent": a, "previous": previous}, nil)
}

// DetachAgent removes a selection while preserving its session and claims.
func (s *Store) DetachAgent(ctx context.Context, project, expected string) error {
	return s.remote.Call(ctx, "agents.detach", map[string]string{"project": project, "expected": expected}, nil)
}
