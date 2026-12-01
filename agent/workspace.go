package agent

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/corymhall/commentry.nvim/executor"
	"github.com/corymhall/commentry.nvim/inbox"
	"github.com/corymhall/commentry.nvim/pibridge"
)

// WorkspaceDelivery identifies a v2 project and a local inbox action.
type WorkspaceDelivery struct {
	Workspace  string
	ProjectID  string
	WorktreeID string
	Identity   string
	Thread     string
	AttemptID  string
	ResumeID   string
	Approve    bool
	Action     string
	Mode       string
}

// WorkspaceReceipt keeps queued work distinct from locally submitted work.
type WorkspaceReceipt struct {
	Sent    int      `json:"sent"`
	Queued  int      `json:"queued"`
	Skipped int      `json:"skipped"`
	Failed  int      `json:"failed"`
	Errors  []string `json:"errors"`
}

const (
	batchQueueMode  = "queue"
	defaultLeaseMS  = 3600000
	batchNoticeBody = `COMMENTRY_BATCH_V2
A saved Commentry request is waiting for this session. Use the Commentry skill and discover the Commentry v2 request tools in Executor.
For each item, read requests.get using workspace, identity if supplied, and request_id even if you already know the discussion. Continue only if the request is open and its active attempt matches attempt_id and has not passed expires_at. Repeated notices are reminders, not new jobs.
Fetch the frozen messages with requests.history (request_id and thread_id) and the named anchors with anchors.evidence (anchor_ids). Page as needed. Use the saved instructions as the assignment; captures and messages are context. Acknowledge the attempt with requests.acknowledge and a durable key before taking action. Stop if the acknowledgement fails or the claim is lost. Renew the lease if needed.
If the attempt generation is greater than one, this is a retry or handoff of the same saved work. Check the session and worktree for partial or already completed work before repeating edits or commands.
Save the answer with requests.finish, using that same attempt_id, the answer body, and a durable key such as answer-<attempt_id>. Do not answer only in terminal chat. Leave the original capture, human read state, and thread resolution unchanged.`
)

type workspaceAPI struct {
	*executor.CommandClient
	WorkspaceDelivery
	directory string
}

func (api workspaceAPI) call(ctx context.Context, name string, input map[string]any, out any) error {
	input["workspace"] = api.Workspace
	if api.Identity != "" {
		input["identity"] = api.Identity
	}
	return api.Call(ctx, "v2."+name, input, out)
}

func (api workspaceAPI) deliveryScope(input map[string]any) map[string]any {
	input["project_id"] = api.ProjectID
	if api.WorktreeID != "" {
		input["worktree_id"] = api.WorktreeID
	}
	return input
}

func (api workspaceAPI) write(ctx context.Context, name string, input map[string]any, out any) error {
	if _, ok := input["key"]; !ok {
		input["key"] = rand.Text()
	}
	return api.call(ctx, name, input, out)
}

type workspaceAttempt struct {
	ID        string `json:"id"`
	SessionID string `json:"session_id"`
	Status    string `json:"status"`
	ExpiresAt int64  `json:"expires_at"`
}

type workspaceRequest struct {
	ID      string            `json:"id"`
	Thread  string            `json:"thread_id"`
	State   string            `json:"state"`
	Mode    string            `json:"mode"`
	Actor   string            `json:"actor_id"`
	Route   int64             `json:"route_seq"`
	Attempt *workspaceAttempt `json:"attempt"`
}

func (r workspaceRequest) active() bool {
	return r.Attempt != nil && r.Attempt.Status == "active"
}

type workspaceNotice struct {
	Thread    string `json:"thread_id"`
	RequestID string `json:"request_id"`
	AttemptID string `json:"attempt_id"`
}

func workspacePrompt(scope WorkspaceDelivery, items []workspaceNotice) string {
	body, _ := json.Marshal(struct {
		Workspace string            `json:"workspace"`
		Identity  string            `json:"identity,omitempty"`
		Items     []workspaceNotice `json:"items"`
	}{scope.Workspace, scope.Identity, items})
	return batchNoticeBody + "\n" + string(body)
}

// The local host checks the selected session before submitting claimed work.
type workspaceHost struct {
	api       workspaceAPI
	project   string
	selected  inbox.Agent
	sessionID string
	piSession string
	receipt   WorkspaceReceipt
}

// DeliverWorkspace saves or delivers v2 work through the selected local agent.
func DeliverWorkspace(ctx context.Context, directory, project string, options WorkspaceDelivery) (WorkspaceReceipt, error) {
	client := executor.NewCommandClient(ctx, directory, os.Stderr)
	defer client.Close()
	host := workspaceHost{
		api:     workspaceAPI{CommandClient: client, WorkspaceDelivery: options, directory: directory},
		project: project,
		receipt: WorkspaceReceipt{Errors: []string{}},
	}
	selected, err := host.api.selectedTarget(ctx, project)
	if err != nil {
		return host.receipt, err
	}
	host.selected = selected
	err = host.run(ctx)
	return host.receipt, err
}

func (h *workspaceHost) run(ctx context.Context) error {
	if h.api.Workspace == "" || h.api.ProjectID == "" {
		return fmt.Errorf("workspace and project binding are required")
	}
	switch h.api.Action {
	case "send", "notify", "handoff", "retry":
		if err := h.api.checkThread(ctx); err != nil {
			return err
		}
		if h.api.Action == "send" {
			return h.send(ctx)
		}
		return h.recover(ctx)
	case "resume-claim":
		return h.resumeClaim(ctx)
	case "send-all":
		works, err := h.api.saveProjectRequests(ctx, &h.receipt)
		if err != nil {
			return err
		}
		return h.dispatch(ctx, works)
	case "dispatch":
		works, err := h.api.pending(ctx)
		if err != nil {
			return err
		}
		return h.dispatch(ctx, works)
	default:
		return fmt.Errorf("unknown workspace delivery action %q", h.api.Action)
	}
}

func (api workspaceAPI) checkThread(ctx context.Context) error {
	if api.Thread == "" {
		return fmt.Errorf("this action requires a thread")
	}
	var detail struct {
		Thread struct {
			Project  string `json:"project_id"`
			Worktree string `json:"worktree_id"`
		} `json:"thread"`
	}
	if err := api.call(ctx, "threads.get", map[string]any{"thread_id": api.Thread}, &detail); err != nil {
		return err
	}
	if detail.Thread.Project != api.ProjectID {
		return fmt.Errorf("thread is outside the bound workspace project")
	}
	if api.WorktreeID != "" && detail.Thread.Worktree != api.WorktreeID {
		return fmt.Errorf("thread is outside the bound worktree")
	}
	return nil
}

func (h *workspaceHost) prepare(ctx context.Context) error {
	if h.sessionID != "" {
		return nil
	}
	a := h.selected
	if a.ID == "" {
		return fmt.Errorf("no project agent selected; attach an existing session first")
	}
	if _, err := sessionState(ctx, a, h.api.WorktreeID != ""); err != nil {
		return err
	}
	host, err := os.Hostname()
	if err != nil {
		return err
	}
	externalID := a.ID
	if nativePi(a) {
		h.piSession, err = h.probePi(ctx)
		if err != nil {
			return err
		}
		externalID = h.piSession
	}
	var session struct {
		ID string `json:"id"`
	}
	key := fmt.Sprintf("rex-session-%x", sha256.Sum256([]byte(host+"\x00"+a.Harness+"\x00"+externalID)))
	if err := h.api.write(ctx, "sessions.register", map[string]any{
		"key": key, "runtime": a.Harness, "host": host, "external_id": externalID,
	}, &session); err != nil {
		return err
	}
	if session.ID == "" {
		return fmt.Errorf("missing workspace session receipt")
	}
	h.sessionID = session.ID
	return nil
}

func (api workspaceAPI) get(ctx context.Context, id string) (workspaceRequest, error) {
	var req workspaceRequest
	err := api.call(ctx, "requests.get", map[string]any{"request_id": id}, &req)
	return req, err
}

func (h *workspaceHost) send(ctx context.Context) error {
	args := map[string]any{"thread_id": h.api.Thread, "mode": h.api.Mode}
	if h.api.Mode == "steer" {
		if err := h.prepare(ctx); err != nil {
			return err
		}
		args["recipient_session_id"] = h.sessionID
	}
	var saved struct {
		ID string `json:"id"`
	}
	if err := h.api.write(ctx, "requests.send", args, &saved); err != nil {
		return err
	}
	if saved.ID == "" {
		h.receipt.Skipped++
		return nil
	}
	req, err := h.api.get(ctx, saved.ID)
	if err != nil {
		return fmt.Errorf("request saved; inspect it before trying again: %w", err)
	}
	if req.State != "open" || req.active() {
		h.receipt.Skipped++
		return nil
	}
	if req.Mode != h.api.Mode {
		return fmt.Errorf("request already saved in %s mode; inspect it before sending in %s mode", req.Mode, h.api.Mode)
	}
	return h.dispatch(ctx, []workspaceRequest{req})
}

func (h *workspaceHost) recover(ctx context.Context) error {
	retry := h.api.Action == "retry"
	if h.api.AttemptID == "" {
		return fmt.Errorf("delivery recovery requires the observed attempt ID; refresh the inbox")
	}
	req, err := h.api.outstanding(ctx)
	if err != nil {
		return err
	}
	if !req.active() || req.Attempt.ID != h.api.AttemptID {
		return fmt.Errorf("delivery attempt has changed; refresh the inbox before recovering it")
	}
	if err = h.prepare(ctx); err != nil {
		return err
	}
	if h.api.Action == "notify" {
		return h.notify(ctx, req)
	}
	assignment := map[string]any{
		"request_id": req.ID, "expected_route": req.Route, "expected_attempt": req.Attempt.ID,
		"recipient_session_id": h.sessionID,
	}
	if retry {
		assignment["expired_only"] = true
	}
	var assigned struct {
		Cursor int64 `json:"cursor"`
	}
	if err := h.api.write(ctx, "requests.assign", assignment, &assigned); err != nil {
		return err
	}
	if assigned.Cursor <= 0 {
		return fmt.Errorf("assignment saved without a route receipt; inspect the inbox before recovering")
	}
	h.receipt.Queued = 1
	return h.dispatchBatch(ctx, []workspaceRequest{req}, &assigned.Cursor)
}

func (h *workspaceHost) notify(ctx context.Context, req workspaceRequest) error {
	if req.Attempt.SessionID != h.sessionID || req.Attempt.ExpiresAt <= time.Now().UnixMilli() {
		return fmt.Errorf("the saved attempt is on another session or expired; use an explicit handoff")
	}
	if err := h.submit(ctx, req.Mode, []workspaceNotice{{req.Thread, req.ID, req.Attempt.ID}}); err != nil {
		return err
	}
	h.receipt.Sent++
	return nil
}

type stagedRequest struct {
	Thread       string `json:"thread_id"`
	Status       string `json:"status"`
	Error        string `json:"error"`
	ID           string `json:"request_id"`
	Dispatchable *bool  `json:"dispatchable"`
}

func (r stagedRequest) ready() bool {
	// Older receipts omit dispatchable; claim_batch still checks races.
	return r.ID != "" && (r.Dispatchable == nil || *r.Dispatchable)
}

func (api workspaceAPI) saveProjectRequests(ctx context.Context, result *WorkspaceReceipt) ([]workspaceRequest, error) {
	var work []workspaceRequest
	after := ""
	for {
		var page struct {
			Items []stagedRequest `json:"items"`
			Next  string          `json:"next"`
		}
		args := api.deliveryScope(map[string]any{"mode": batchQueueMode})
		if after != "" {
			args["after_id"] = after
		}
		if err := api.write(ctx, "requests.send_batch", args, &page); err != nil {
			return nil, err
		}
		for _, row := range page.Items {
			if row.ready() {
				work = append(work, workspaceRequest{ID: row.ID, Thread: row.Thread, Mode: batchQueueMode})
			}
			switch row.Status {
			case "failed":
				result.Failed++
				result.Errors = append(result.Errors, row.Thread+": "+row.Error)
			case "existing", "skipped":
				result.Skipped++
			}
		}
		if page.Next == "" {
			return work, nil
		}
		after = page.Next
	}
}

type workspaceRequestPage struct {
	Items  []workspaceRequest `json:"items"`
	More   bool               `json:"has_more"`
	Cursor int64              `json:"cursor"`
}

func (api workspaceAPI) pending(ctx context.Context) ([]workspaceRequest, error) {
	var work []workspaceRequest
	var after int64
	for {
		var page workspaceRequestPage
		if err := api.call(ctx, "requests.pending", api.deliveryScope(map[string]any{"after": after}), &page); err != nil {
			return nil, err
		}
		work = append(work, page.Items...)
		if !page.More {
			return work, nil
		}
		after = page.Cursor
	}
}

func (api workspaceAPI) outstanding(ctx context.Context) (workspaceRequest, error) {
	var me struct {
		Actor string `json:"actor_id"`
	}
	if err := api.call(ctx, "members.me", map[string]any{}, &me); err != nil {
		return workspaceRequest{}, err
	}
	var after int64
	for {
		var page workspaceRequestPage
		if err := api.call(ctx, "requests.list", map[string]any{"thread_id": api.Thread, "after": after}, &page); err != nil {
			return workspaceRequest{}, err
		}
		req, err := api.firstActive(ctx, me.Actor, page.Items)
		if err != nil || req.active() || !page.More {
			return req, err
		}
		after = page.Cursor
	}
}

func (api workspaceAPI) firstActive(ctx context.Context, actor string, requests []workspaceRequest) (workspaceRequest, error) {
	for _, item := range requests {
		if item.Actor != actor || item.State != "open" {
			continue
		}
		result, err := api.get(ctx, item.ID)
		if err != nil || (result.active() && result.Attempt.ID == api.AttemptID) {
			return result, err
		}
	}
	return workspaceRequest{}, nil
}

func (h *workspaceHost) dispatch(ctx context.Context, work []workspaceRequest) error {
	h.receipt.Queued = len(work)
	if len(work) == 0 || h.selected.ID == "" {
		return nil
	}
	if err := h.prepare(ctx); err != nil {
		return fmt.Errorf("requests are saved for delivery: %w", err)
	}
	for len(work) != 0 {
		n := deliveryBatchSize(work)
		if err := h.dispatchBatch(ctx, work[:n], nil); err != nil {
			return err
		}
		work = work[n:]
	}
	return nil
}

func deliveryBatchSize(work []workspaceRequest) int {
	if work[0].Mode != batchQueueMode {
		return 1
	}
	for i := 1; i < min(25, len(work)); i++ {
		if work[i].Mode != batchQueueMode {
			return i
		}
	}
	return min(25, len(work))
}

func (h *workspaceHost) dispatchBatch(ctx context.Context, work []workspaceRequest, expectedRoute *int64) error {
	ids := make([]string, 0, len(work))
	for _, req := range work {
		ids = append(ids, req.ID)
	}
	var claims claimBatchReceipt
	input := h.api.deliveryScope(map[string]any{
		"request_ids": ids, "mode": work[0].Mode,
		"session_id": h.sessionID, "lease_ms": defaultLeaseMS,
	})
	if expectedRoute != nil {
		input["expected_route"] = *expectedRoute
		input["exact_session"] = true
	}
	if err := h.api.write(ctx, "requests.claim_batch", input, &claims); err != nil {
		return h.savePausedClaim(err, h.claimContinuation(work[0].Mode, ids))
	}
	return h.submitClaims(ctx, work[0].Mode, claims)
}

func (h *workspaceHost) submitClaims(ctx context.Context, mode string, claims claimBatchReceipt) error {
	batch := make([]workspaceNotice, 0, len(claims.Items))
	for _, item := range claims.Items {
		if item.AttemptID == "" {
			h.receipt.Skipped++
			h.receipt.Queued--
			continue
		}
		batch = append(batch, item)
	}
	if len(batch) == 0 {
		return nil
	}
	if err := h.submit(ctx, mode, batch); err != nil {
		// The native write may have reached the process. Keep the lease and
		// require an explicit notification or handoff before resubmitting.
		return fmt.Errorf("delivery not confirmed; inspect the selected agent before trying again: %w", err)
	}
	h.receipt.Sent += len(batch)
	h.receipt.Queued -= len(batch)
	return nil
}

func (h *workspaceHost) probePi(ctx context.Context) (string, error) {
	directory, err := dataDirectory(h.api.directory)
	if err != nil {
		return "", err
	}
	return pibridge.Session(ctx, h.selected.ID, h.selected.Project, directory)
}

func (h *workspaceHost) submit(ctx context.Context, mode string, items []workspaceNotice) error {
	dir, a := h.api.directory, h.selected
	current, err := h.api.selectedTarget(ctx, h.project)
	if err != nil {
		return err
	}
	if current != a {
		return fmt.Errorf("project agent selection changed during delivery")
	}
	if _, err = sessionState(ctx, a, h.api.WorktreeID != ""); err != nil {
		return err
	}
	directory, err := dataDirectory(dir)
	if err != nil {
		return err
	}
	prompt := workspacePrompt(h.api.WorkspaceDelivery, items)
	if nativePi(a) {
		return pibridge.SendToSession(ctx, a.ID, a.Project, directory, h.piSession, prompt, mode)
	}
	return deliver(ctx, a, prompt, mode)
}
