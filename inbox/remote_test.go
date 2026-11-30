package inbox_test

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

// TestUnavailableExecutorNeverFallsBack prevents split inbox history.
func TestUnavailableExecutorNeverFallsBack(t *testing.T) {
	directory := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	if _, err := inbox.Open(directory).Execute(t.Context(), inbox.Request{Action: "queue", Thread: "example"}); err == nil {
		t.Fatal("unavailable Executor accepted a queue request")
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("failed remote write created local inbox files: %v", entries)
	}
}

// TestProjectCancellation checks cancellation during project discovery.
func TestProjectCancellation(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := inbox.Project(ctx, t.TempDir()); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}
