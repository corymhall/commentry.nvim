// Package inbox resolves local checkouts and their workspace destinations.
package inbox

// Agent identifies an existing session selected for a project's deliveries.
type Agent struct {
	ID         string `json:"id"`
	Project    string `json:"project"`
	Harness    string `json:"harness"`
	Name       string `json:"name,omitempty"`
	RexSession string `json:"rex_session,omitempty"`
	RexBlock   string `json:"rex_block,omitempty"`
}
