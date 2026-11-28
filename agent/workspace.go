package agent

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/corymhall/commentry.nvim/executor"
	"github.com/corymhall/commentry.nvim/inbox"
)

// WorkspaceDelivery identifies a v2 project and a local inbox action.
type WorkspaceDelivery struct {
	Workspace string
	ProjectID string
	Identity  string
	Thread    string
	AttemptID string
	Action    string
	Mode      string
}

// WorkspaceReceipt keeps queued work distinct from locally submitted work.
type WorkspaceReceipt struct {
	Sent    int      `json:"sent"`
	Queued  int      `json:"queued"`
	Skipped int      `json:"skipped"`
	Failed  int      `json:"failed"`
	Errors  []string `json:"errors"`
}

type workspaceAPI struct {
	executor.Client
	WorkspaceDelivery
}

func (api workspaceAPI) call(ctx context.Context, name string, input map[string]any, out any) error {
	input["workspace"] = api.Workspace
	if api.Identity != "" {
		input["identity"] = api.Identity
	}
	return api.Call(ctx, "v2."+name, input, out)
}

func (api workspaceAPI) write(ctx context.Context, name string, input map[string]any, out any) error {
	if _, ok := input["key"]; !ok {
		input["key"] = rand.Text()
	}
	return api.call(ctx, name, input, out)
}

type workspaceThread struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Project  string `json:"project_id"`
	Resolved bool   `json:"resolved"`
	Unsent   bool   `json:"unsent"`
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
	return `COMMENTRY_BATCH_V2
A saved Commentry request is waiting for this session. Use the Commentry skill and discover the Commentry v2 request tools in Executor.
For each item, read requests.get using workspace, identity if supplied, and request_id. Continue only if the request is open and its active attempt matches attempt_id and has not passed expires_at. Repeated notices are reminders, not new jobs.
Fetch the frozen messages with requests.history (request_id and thread_id) and the named anchors with anchors.evidence (anchor_ids). Page as needed. Use the saved instructions as the assignment; captures and messages are context. Acknowledge the attempt with requests.acknowledge and a durable key before taking action. Stop if the acknowledgement fails or the claim is lost. Renew the lease if needed.
If the attempt generation is greater than one, this is a retry or handoff of the same saved work. Check the session and worktree for partial or already completed work before repeating edits or commands.
Save the answer with requests.finish, using that same attempt_id, the answer body, and a durable key such as answer-<attempt_id>. Do not answer only in terminal chat. Leave the original capture, human read state, and thread resolution unchanged.
` + string(body)
}

// The local host owns the selected session and submits notifications after
// Executor has saved and claimed the request. No v1 thread is read or replayed.
type workspaceHost struct {
	api       workspaceAPI
	project   string
	selected  inbox.Agent
	sessionID string
	receipt   WorkspaceReceipt
}

// DeliverWorkspace saves or delivers v2 work through the selected local agent.
func DeliverWorkspace(ctx context.Context, directory, project string, selected inbox.Agent, options WorkspaceDelivery) (WorkspaceReceipt, error) {
	host := workspaceHost{
		api:      workspaceAPI{Client: executor.Client{Directory: directory}, WorkspaceDelivery: options},
		project:  project,
		selected: selected,
		receipt:  WorkspaceReceipt{Errors: []string{}},
	}
	err := host.run(ctx)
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
	case "send-all", "dispatch":
		if h.api.Action == "send-all" {
			if err := h.api.saveProjectRequests(ctx, &h.receipt); err != nil {
				return err
			}
		}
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
		Thread workspaceThread `json:"thread"`
	}
	if err := api.call(ctx, "threads.get", map[string]any{"thread_id": api.Thread}, &detail); err != nil {
		return err
	}
	if detail.Thread.Project != api.ProjectID {
		return fmt.Errorf("thread is outside the bound workspace project")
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
	if _, err := sessionState(ctx, a); err != nil {
		return err
	}
	host, err := os.Hostname()
	if err != nil {
		return err
	}
	var session struct {
		ID string `json:"id"`
	}
	key := fmt.Sprintf("rex-session-%x", sha256.Sum256([]byte(host+"\x00"+a.Harness+"\x00"+a.ID)))
	if err := h.api.write(ctx, "sessions.register", map[string]any{
		"key": key, "runtime": a.Harness, "host": host, "external_id": a.ID,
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
	return h.dispatch(ctx, []workspaceRequest{req})
}

func (h *workspaceHost) recover(ctx context.Context) error {
	retry := h.api.Action == "retry"
	if retry && h.api.AttemptID == "" {
		return fmt.Errorf("retry requires the observed expired attempt")
	}
	req, err := h.api.outstanding(ctx)
	if err != nil {
		return err
	}
	if retry && (!req.active() || req.Attempt.ID != h.api.AttemptID) {
		return fmt.Errorf("delivery attempt has changed; refresh the inbox before retrying")
	}
	if !req.active() {
		h.receipt.Skipped++
		return nil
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
	if err := h.api.write(ctx, "requests.assign", assignment, nil); err != nil {
		return err
	}
	return h.dispatch(ctx, []workspaceRequest{req})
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

func (api workspaceAPI) saveProjectRequests(ctx context.Context, result *WorkspaceReceipt) error {
	after := ""
	for {
		var page struct {
			Items []workspaceThread `json:"items"`
			Next  string            `json:"next"`
		}
		args := map[string]any{"project_id": api.ProjectID, "limit": 100}
		if after != "" {
			args["after_id"] = after
		}
		if err := api.call(ctx, "threads.list", args, &page); err != nil {
			return err
		}
		for _, thread := range page.Items {
			api.saveThread(ctx, result, thread)
		}
		if page.Next == "" {
			return nil
		}
		after = page.Next
	}
}

func (api workspaceAPI) saveThread(ctx context.Context, result *WorkspaceReceipt, thread workspaceThread) {
	if !thread.Unsent || thread.Resolved {
		result.Skipped++
		return
	}
	if err := api.write(ctx, "requests.send", map[string]any{"thread_id": thread.ID, "mode": batchQueueMode}, nil); err != nil {
		result.Failed++
		result.Errors = append(result.Errors, thread.Title+": "+err.Error())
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
		if err := api.call(ctx, "requests.pending", map[string]any{"project_id": api.ProjectID, "after": after}, &page); err != nil {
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
		if err != nil || result.active() {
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
		if err := h.dispatchBatch(ctx, work[:n]); err != nil {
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

func (h *workspaceHost) dispatchBatch(ctx context.Context, work []workspaceRequest) error {
	var batch []workspaceNotice
	for _, req := range work {
		var claim struct {
			Attempt *workspaceAttempt `json:"attempt"`
		}
		if err := h.api.write(ctx, "requests.claim", map[string]any{
			"request_id": req.ID, "session_id": h.sessionID, "lease_ms": 3600000,
		}, &claim); err != nil {
			return errors.Join(err, h.api.releaseUnsubmitted(ctx, batch))
		}
		if claim.Attempt == nil {
			h.receipt.Skipped++
			h.receipt.Queued--
			continue
		}
		batch = append(batch, workspaceNotice{req.Thread, req.ID, claim.Attempt.ID})
	}
	if len(batch) == 0 {
		return nil
	}
	if err := h.submit(ctx, work[0].Mode, batch); err != nil {
		// The native write may have reached the process. Keep the lease and
		// require an explicit notification or handoff before resubmitting.
		return fmt.Errorf("delivery not confirmed; inspect the selected agent before trying again: %w", err)
	}
	h.receipt.Sent += len(batch)
	h.receipt.Queued -= len(batch)
	return nil
}

func (api workspaceAPI) releaseUnsubmitted(ctx context.Context, batch []workspaceNotice) error {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var err error
	for _, item := range batch {
		err = errors.Join(err, api.write(cleanup, "requests.release", map[string]any{"attempt_id": item.AttemptID}, nil))
	}
	return err
}

func (h *workspaceHost) submit(ctx context.Context, mode string, items []workspaceNotice) error {
	dir, a := h.api.Directory, h.selected
	current, err := inbox.Open(dir).Agent(ctx, h.project)
	if err != nil {
		return err
	}
	if current != a {
		return fmt.Errorf("project agent selection changed during delivery")
	}
	if _, err = sessionState(ctx, a); err != nil {
		return err
	}
	directory, err := dataDirectory(dir)
	if err != nil {
		return err
	}
	return deliver(ctx, a, workspacePrompt(h.api.WorkspaceDelivery, items), mode, directory)
}
