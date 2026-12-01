package pibridge

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestNativeSubmissionDoesNotReplay verifies an uncertain native receipt never
// causes a retry or a second transport submission.
func TestNativeSubmissionDoesNotReplay(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "commentry-native-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("COMMENTRY_PI_RUNTIME_DIR", root)
	target := "rex/block/123"
	listener, err := net.Listen("unix", Socket(target))
	if err != nil {
		t.Fatal(err)
	}
	var count atomic.Int32
	server := &http.Server{ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/status" {
			_ = json.NewEncoder(w).Encode(receipt{Target: target, Session: "session", Project: "/project", Directory: "/data"})
			return
		}
		var input map[string]string
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		if input["session"] != "session" || input["mode"] != "queue" || input["text"] != "notification" {
			t.Errorf("bad native submission: %v", input)
		}
		count.Add(1)
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":"lost receipt"}`))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	if _, err = Send(t.Context(), target, "/project", "/data", "notification", "queue"); err == nil {
		t.Fatal("accepted lost receipt")
	}
	if count.Load() != 1 {
		t.Fatalf("submitted %d times", count.Load())
	}
}

// TestSendReturnsSessionAndRejectsMismatch verifies successful delivery and
// session pinning in SendToSession.
func TestSendReturnsSessionAndRejectsMismatch(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "commentry-native-ok-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("COMMENTRY_PI_RUNTIME_DIR", root)
	target := "rex/block/456"
	listener, err := net.Listen("unix", Socket(target))
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/status" {
			_ = json.NewEncoder(w).Encode(receipt{Target: target, Session: "pi-sess-1", Project: "/project", Directory: "/data"})
			return
		}
		var input map[string]string
		_ = json.NewDecoder(r.Body).Decode(&input)
		_ = json.NewEncoder(w).Encode(receipt{
			Target: target, Session: "pi-sess-1", Project: "/project",
			Directory: "/data", Mode: input["mode"], Submitted: true,
		})
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	got, err := Send(t.Context(), target, "/project", "/data", "COMMENTRY_BATCH", "steer")
	if err != nil || got != "pi-sess-1" {
		t.Fatalf("Send = (%q, %v), want (pi-sess-1, nil)", got, err)
	}
	if _, err = SendToSession(t.Context(), target, "/project", "/data", "other-session", "COMMENTRY_BATCH", "queue"); err == nil || !strings.Contains(err.Error(), "Pi conversation changed") {
		t.Fatalf("expected mismatch error, got %v", err)
	}
}
