package executor

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestCallResponse checks the CLI's execution and tool results separately.
func TestCallResponse(t *testing.T) {
	t.Parallel()
	const path = "tools.commentry.v2.threads.seen"
	for _, tc := range []struct {
		name, response, failure string
	}{
		{"success", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.v2.threads.seen","ok":true,"value":7}}}`, ""},
		{"login", `{"error":{"code":"NotSignedIn","message":"run executor login"}}`, "run executor login"},
		{"approval", `{"status":"approval-required","requestId":"approval-1"}`, "approval-1"},
		{"input", `{"status":"input-required","requestId":"input-1"}`, "input-1"},
		{"execution failure", `{"status":"completed","execution":{"ok":false,"error":{"message":"execution failed"}}}`, "execution failed"},
		{"conflicting error", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.v2.threads.seen","ok":true,"value":7,"error":"inconsistent result"}}}`, "inconsistent result"},
		{"operation failure", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.commentry.v2.threads.seen","ok":false,"error":{"message":"operation failed"}}}}`, "operation failed"},
		{"mismatched path", `{"status":"completed","execution":{"ok":true,"value":{"path":"tools.other.v2.threads.seen","ok":true,"value":7}}}`, "no successful result"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var response executorReply
			if err := json.Unmarshal([]byte(tc.response), &response); err != nil {
				t.Fatal(err)
			}
			var result int
			err := response.decode(path, nil, &result)
			if tc.failure == "" {
				if err != nil || result != 7 {
					t.Fatalf("result=%d, error=%v", result, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), tc.failure) {
				t.Fatalf("expected %q, got %v", tc.failure, err)
			}
		})
	}
}
