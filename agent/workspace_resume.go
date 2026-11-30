package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/corymhall/commentry.nvim/executor"
	"github.com/corymhall/commentry.nvim/inbox"
)

type claimBatchReceipt struct {
	Items []workspaceNotice `json:"items"`
}

// Persist only the local continuation, not credentials or captured content.
// Executor still owns the paused call and grants at most one resume result.
type claimContinuation struct {
	Workspace, ProjectID, Identity, Checkout, SessionID, Mode string
	PiSession, WorktreeID                                     string
	Agent                                                     inbox.Agent
	RequestIDs                                                []string
}

func (h *workspaceHost) claimContinuation(mode string, ids []string) claimContinuation {
	return claimContinuation{
		Workspace: h.api.Workspace, ProjectID: h.api.ProjectID, WorktreeID: h.api.WorktreeID, Identity: h.api.Identity,
		Checkout: h.project, Mode: mode, Agent: h.selected,
		SessionID: h.sessionID, PiSession: h.piSession, RequestIDs: ids,
	}
}

func (h *workspaceHost) continuationPath(id string) (string, error) {
	dir, err := dataDirectory(h.api.directory)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "claim-continuations", fmt.Sprintf("%x.json", sha256.Sum256([]byte(id)))), nil
}

func (h *workspaceHost) savePausedClaim(err error, state claimContinuation) error {
	pause, ok := errors.AsType[*executor.PauseError](err)
	if !ok || pause.ID == "" {
		return err
	}
	path, pathErr := h.continuationPath(pause.ID)
	if pathErr != nil {
		return pathErr
	}
	if writeErr := storeContinuation(path, state); writeErr != nil {
		return fmt.Errorf("cannot save the local approval continuation; do not resume the claim: %w", writeErr)
	}
	approval := " after answering in the browser"
	if pause.ApprovalURL == "" {
		approval = " (add --approve only to explicitly approve)"
	}
	location := ""
	if pause.ApprovalURL != "" {
		location = " at " + pause.ApprovalURL
	}
	directory := filepath.Dir(filepath.Dir(path))
	return fmt.Errorf("claim paused in Executor%s; continue with %s%s; do not run executor resume separately", location, state.resumeCommand(directory, pause.ID), approval)
}

func (s claimContinuation) resumeCommand(directory, id string) string {
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }
	command := "commentry --directory " + quote(directory) + " agent --project " + quote(s.Checkout) +
		" inbox-v2 --workspace " + quote(s.Workspace) + " --project-id " + quote(s.ProjectID)
	if s.WorktreeID != "" {
		command += " --worktree-id " + quote(s.WorktreeID)
	}
	if s.Identity != "" {
		command += " --identity " + quote(s.Identity)
	}
	return command + " --action resume-claim --resume-id " + quote(id)
}

func storeContinuation(path string, state claimContinuation) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, "pending-*.json")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	if err := errors.Join(json.NewEncoder(file).Encode(state), file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func (h *workspaceHost) resumeClaim(ctx context.Context) error {
	state, path, err := h.readContinuation(ctx)
	if err != nil {
		return err
	}
	var claims claimBatchReceipt
	client := executor.Client{Directory: h.api.directory}
	if err := client.ResumeClaim(ctx, h.api.ResumeID, h.api.Approve, &claims); err != nil {
		return h.savePausedClaim(err, state)
	}
	// A validated resume response is consumed before local submission. If its
	// effect becomes uncertain, use explicit recovery, not another resume.
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("consume resumed claim; inspect the inbox before retrying: %w", err)
	}
	if err := state.validateReceipt(claims); err != nil {
		return err
	}
	h.receipt.Queued = len(state.RequestIDs)
	h.filterResumedClaims(ctx, state, claims)
	return h.submitClaims(ctx, state.Mode, claims)
}

func (h *workspaceHost) readContinuation(ctx context.Context) (claimContinuation, string, error) {
	var state claimContinuation
	if h.api.ResumeID == "" {
		return state, "", errors.New("resume-claim requires a saved --resume-id")
	}
	path, err := h.continuationPath(h.api.ResumeID)
	if err != nil {
		return state, "", err
	}
	// #nosec G304 -- The filename is hashed inside the configured local data directory.
	raw, err := os.ReadFile(path)
	if err != nil {
		return state, "", fmt.Errorf("read saved claim continuation: %w", err)
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		return state, "", err
	}
	if state.Workspace != h.api.Workspace || state.ProjectID != h.api.ProjectID || state.WorktreeID != h.api.WorktreeID || state.Identity != h.api.Identity || state.Checkout != h.project || state.Agent != h.selected {
		return state, "", errors.New("saved claim target or workspace changed; inspect delivery before recovering")
	}
	if _, err = sessionState(ctx, h.selected, h.api.WorktreeID != ""); err != nil {
		return state, "", err
	}
	if nativePi(h.selected) != (state.PiSession != "") {
		return state, "", errors.New("saved claim has no matching Pi transport and conversation; inspect delivery before recovering")
	}
	if state.PiSession != "" {
		active, err := h.probePi(ctx)
		if err != nil {
			return state, "", err
		}
		if active != state.PiSession {
			return state, "", errors.New("the Pi conversation changed; inspect delivery before recovering")
		}
		h.piSession = state.PiSession
	}
	return state, path, nil
}

func (s claimContinuation) validateReceipt(claims claimBatchReceipt) error {
	if len(s.RequestIDs) != len(claims.Items) {
		return errors.New("claim receipt does not match the original request batch; inspect the inbox")
	}
	for i, item := range claims.Items {
		if item.RequestID != s.RequestIDs[i] || (item.AttemptID != "" && item.Thread == "") {
			return errors.New("claim receipt does not match the original request batch; inspect the inbox")
		}
	}
	return nil
}

// A stale or unreadable attempt must not prevent other verified attempts in
// the receipt from reaching the original runtime.
func (h *workspaceHost) filterResumedClaims(ctx context.Context, state claimContinuation, claims claimBatchReceipt) {
	for i, item := range claims.Items {
		if item.AttemptID == "" {
			continue
		}
		req, err := h.api.get(ctx, item.RequestID)
		if err == nil && state.matchesAttempt(req, item) {
			continue
		}
		if err != nil {
			h.receipt.Failed++
			h.receipt.Errors = append(h.receipt.Errors, fmt.Sprintf("claim %s not submitted; inspect the inbox: %v", item.AttemptID, err))
		}
		claims.Items[i].AttemptID = ""
	}
}

func (s claimContinuation) matchesAttempt(req workspaceRequest, item workspaceNotice) bool {
	return req.active() && req.State == "open" && req.Mode == s.Mode && req.Thread == item.Thread && req.Attempt.ID == item.AttemptID && req.Attempt.SessionID == s.SessionID && req.Attempt.ExpiresAt > time.Now().UnixMilli()
}
