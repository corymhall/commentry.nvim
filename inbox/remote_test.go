package inbox_test

import (
	"testing"

	"github.com/corymhall/commentry.nvim/inbox"
)

// TestUnavailableExecutorNeverFallsBack prevents split inbox history.
func TestUnavailableExecutorNeverFallsBack(t *testing.T) {
	directory := t.TempDir()
	local := openStore(t, directory)
	id := run(t, local, inbox.Request{Action: "create", Project: t.TempDir(), Body: "Original local record"}).(string)
	t.Setenv("PATH", t.TempDir())
	if _, err := inbox.Open(directory).Execute(t.Context(), inbox.Request{Action: "queue", Thread: id}); err == nil {
		t.Fatal("unavailable Executor accepted a queue request")
	}
	current := run(t, local, inbox.Request{Action: "read", Thread: id}).(inbox.Thread)
	if len(current.Queue) != 0 {
		t.Fatal("failed remote write silently mutated the legacy database")
	}
}
