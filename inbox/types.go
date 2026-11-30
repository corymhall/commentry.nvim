// Package inbox calls Executor for project conversations and queued agent work.
package inbox

import "fmt"

// Source is the immutable text or file snapshot captured with a thread.
type Source struct {
	Kind         string            `json:"kind"`
	Lines        []string          `json:"lines"`
	Path         string            `json:"path,omitempty"`
	First        int               `json:"first,omitempty"`
	Last         int               `json:"last,omitempty"`
	ExcerptFirst int               `json:"excerpt_first,omitempty"`
	Origin       string            `json:"origin,omitempty"`
	Filetype     string            `json:"filetype,omitempty"`
	Modified     bool              `json:"modified,omitempty"`
	Git          map[string]string `json:"git,omitempty"`
}

// Attachment is a named code snapshot independent of the original capture.
type Attachment struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Source Source `json:"source"`
	Author string `json:"author"`
	At     string `json:"at"`
}

// Message is a single contribution to a conversation.
type Message struct {
	ID     string `json:"id"`
	Author string `json:"author"`
	Body   string `json:"body"`
	At     string `json:"at"`
}

// Event is a mutation receipt. Comparison receipts are retained on the thread.
type Event struct {
	ID      string `json:"id"`
	Thread  string `json:"thread"`
	Kind    string `json:"kind"`
	Author  string `json:"author"`
	At      string `json:"at"`
	Before  string `json:"before"`
	After   string `json:"after"`
	Label   string `json:"label,omitempty"`
	ClaimID string `json:"claim_id,omitempty"`
	QueueID string `json:"queue_id,omitempty"`
}

// Queued retains an immutable request body alongside its delivery state.
// Skipped and DeliveryError describe one CLI attempt and are not persisted.
type Queued struct {
	AcknowledgedAt string `json:"acknowledged_at,omitempty"`
	Skipped        bool   `json:"skipped,omitempty"`
	DeliveryError  string `json:"delivery_error,omitempty"`
	Error          string `json:"error,omitempty"`
	ID             string `json:"id"`
	Message        string `json:"message"`
	Mode           string `json:"mode"`
	At             string `json:"at"`
	Clock          string `json:"clock"`
	Status         string `json:"status"`
	ClaimID        string `json:"claim_id,omitempty"`
	Author         string `json:"author,omitempty"`
}

// Review is the current explanation, independent of message history.
type Review struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Summary string `json:"summary"`
	Author  string `json:"author"`
	At      string `json:"at"`
}

// ReplyReceipt retains an idempotent reply result.
type ReplyReceipt struct {
	Fingerprint string `json:"fingerprint"`
	Event       Event  `json:"event"`
}

// Session identifies the acting harness session, not the delivery target.
type Session struct {
	Harness string `json:"harness"`
	ID      string `json:"id"`
}

// SessionActivity links an acting session to committed thread activity.
type SessionActivity struct {
	Session  Session  `json:"session"`
	Action   string   `json:"action"`
	At       string   `json:"at"`
	EventID  string   `json:"event_id"`
	ClaimID  string   `json:"claim_id,omitempty"`
	ClaimIDs []string `json:"claim_ids,omitempty"`
}

// Thread contains a capture, conversation, comparisons, and read/work state.
type Thread struct {
	Inbox           string                  `json:"inbox,omitempty"`
	SessionActivity []SessionActivity       `json:"session_activity,omitempty"`
	ReplyReceipts   map[string]ReplyReceipt `json:"reply_receipts,omitempty"`
	// Pending permits editing the initial human message until the first queue
	// transaction commits. Delivery failure or cancellation never restores it.
	Pending           bool         `json:"pending,omitempty"`
	Review            *Review      `json:"review,omitempty"`
	ReviewHistory     []Review     `json:"review_history,omitempty"`
	PrimaryComparison string       `json:"primary_comparison,omitempty"`
	ComparisonHistory []Event      `json:"comparison_history,omitempty"`
	ID                string       `json:"id"`
	Project           string       `json:"project"`
	Title             string       `json:"title"`
	Source            Source       `json:"source"`
	Attachments       []Attachment `json:"attachments,omitempty"`
	CreatedAt         string       `json:"created_at"`
	UpdatedAt         string       `json:"updated_at"`
	Resolved          bool         `json:"resolved"`
	Messages          []Message    `json:"messages"`
	Comparisons       []Event      `json:"comparisons"`
	Queue             []Queued     `json:"queue"`
	Unread            bool         `json:"unread"`
	Incoming          string       `json:"incoming,omitempty"`
	Seen              string       `json:"seen,omitempty"`
	ManualUnread      bool         `json:"manual_unread"`
}

// Request holds v1 RPC fields used by local delivery and its tests.
type Request struct {
	Action   string   `json:"action"`
	Inbox    string   `json:"inbox,omitempty"`
	Mode     string   `json:"mode,omitempty"`
	Thread   string   `json:"thread,omitempty"`
	Project  string   `json:"project,omitempty"`
	Author   string   `json:"author,omitempty"`
	Body     string   `json:"body,omitempty"`
	Text     *string  `json:"text,omitempty"`
	ClaimID  string   `json:"claim_id,omitempty"`
	ClaimIDs []string `json:"claim_ids,omitempty"`
	QueueID  string   `json:"queue_id,omitempty"`
}

func validateInbox(name string) error {
	if name == "" {
		return nil
	}
	if len(name) > 64 {
		return fmt.Errorf("inbox name must be at most 64 characters")
	}
	for i, c := range name {
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || i > 0 && (c == '-' || c == '_') {
			continue
		}
		return fmt.Errorf("inbox must be a lowercase name using letters, digits, underscores or hyphens")
	}
	return nil
}
