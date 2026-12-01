package executor

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

func assertReplyValue(t *testing.T, path, rawJSON, failure string) {
	t.Helper()
	var response executorReply
	if err := json.Unmarshal([]byte(rawJSON), &response); err != nil {
		t.Fatal(err)
	}
	raw, err := response.value(path)
	if failure != "" {
		if err == nil || !strings.Contains(err.Error(), failure) {
			t.Fatalf("expected %q, got %v", failure, err)
		}
		return
	}
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var result int
	if err = json.Unmarshal(raw, &result); err != nil || result != 7 {
		t.Fatalf("result=%d, error=%v", result, err)
	}
}

// TestReplyValue checks execution and tool result decoding independently.
func TestReplyValue(t *testing.T) {
	t.Parallel()
	const path = "tools.commentry.threads.read_state"
	for _, tc := range []struct {
		name, response, failure string
	}{
		{"success", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":true,"value":7}}}`, ""},
		{"login", `{"error":{"code":"NotSignedIn","message":"run executor login"}}`, "run executor login"},
		{"execution failure", `{"status":"completed","execution":{"ok":false,"error":{"message":"execution failed"}}}`, "execution failed"},
		{"conflicting error", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":true,"value":7,"error":"inconsistent result"}}}`, "inconsistent result"},
		{"operation failure", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":false,"error":{"message":"operation failed"}}}}`, "operation failed"},
		{"mismatched path", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.other.threads.read_state","ok":true,"value":7}}}`, "no successful result"},
		{"non-completed", `{"status":"failed","execution":{"ok":true,"value":{"path":"tools.commentry.threads.read_state","ok":true,"value":7}}}`, "no successful result"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			assertReplyValue(t, path, tc.response, tc.failure)
		})
	}
}

// TestValidTool accepts only unversioned inbox, threads, and deliveries tools.
func TestValidTool(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		tool string
		want bool
	}{
		{"inbox.sync", true},
		{"inbox.thread", true},
		{"inbox.locations", true},
		{"inbox.changes", true},
		{"threads.create", true},
		{"threads.edit_draft", true},
		{"deliveries.send", true},
		{"deliveries.finish", true},
		{"v2.inbox.sync", false},
		{"v2.threads.create", false},
		{"v2.requests.send", false},
		{"inbox.", false},
		{"threads.", false},
		{"deliveries.", false},
		{"other.tool", false},
		{"", false},
		{"inbox.sync/extra", false},
		{"inbox.sync bad", false},
	} {
		t.Run(tc.tool, func(t *testing.T) {
			t.Parallel()
			if got := validTool(tc.tool); got != tc.want {
				t.Fatalf("validTool(%q) = %v, want %v", tc.tool, got, tc.want)
			}
		})
	}
}

// TestServeStdioValidation verifies framing and tool namespace validation.
func TestServeStdioValidation(t *testing.T) {
	t.Parallel()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var stderr bytes.Buffer
	done := make(chan error, 1)
	go func() {
		defer func() { _ = outW.Close() }()
		done <- ServeStdio(t.Context(), inR, outW, &stderr)
	}()

	frames := strings.Join([]string{
		`{"id":1,"method":"call","tool":"v2.inbox.sync","input":{}}`,
		`{"id":2,"method":"call","tool":"other.tool","input":{}}`,
		`{"id":3,"method":"call","tool":"inbox.sync"}`,
		`{"id":4,"method":"cancel"}`,
	}, "\n") + "\n"
	go func() {
		_, _ = io.WriteString(inW, frames)
	}()

	got := map[int64]string{}
	dec := json.NewDecoder(outR)
	for len(got) < 3 {
		var msg frontendMessage
		if err := dec.Decode(&msg); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		got[msg.ID] = msg.Error
	}
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeStdio failed: %v", err)
	}
	for _, id := range []int64{1, 2, 3} {
		if !strings.Contains(got[id], "inbox.*, threads.*, or deliveries.*") {
			t.Fatalf("request %d error = %q, want namespace validation error", id, got[id])
		}
	}
}

// TestServeStdioProtocolErrors rejects malformed frames and unknown methods.
func TestServeStdioProtocolErrors(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, frame, want string
	}{
		{"invalid json", "{not json}\n", "invalid Commentry client frame"},
		{"unknown method", `{"id":1,"method":"bogus"}` + "\n", "unknown Commentry client method"},
		{"zero id", `{"id":0,"method":"call","tool":"inbox.sync","input":{}}` + "\n", "invalid or duplicate"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var out, stderr bytes.Buffer
			err := ServeStdio(t.Context(), strings.NewReader(tc.frame), &out, &stderr)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want substring %q", err, tc.want)
			}
		})
	}
}

// TestMakePrompt infers approval vs input prompt kind and sorts field names.
func TestMakePrompt(t *testing.T) {
	t.Parallel()
	approval := makePrompt("", nil, "")
	if approval.Kind != "approval" || approval.Message == "" || len(approval.Fields) != 0 {
		t.Fatalf("unexpected approval prompt: %+v", approval)
	}
	schema := map[string]any{"properties": map[string]any{"zeta": map[string]any{}, "alpha": map[string]any{}}}
	input := makePrompt("Provide values", schema, "")
	if input.Kind != "input" || strings.Join(input.Fields, ",") != "alpha,zeta" {
		t.Fatalf("unexpected input prompt: %+v", input)
	}
}
