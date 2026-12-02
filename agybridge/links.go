// Package agybridge submits Commentry notifications to local Antigravity CLI
// (agy) sessions through the agentapi CLI without using terminal paste.
package agybridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/corymhall/commentry.nvim/inbox"
)

const (
	linksDirName  = "agy-links"
	linksLockName = ".lock"
	maxAncestors  = 12
	psCallTimeout = time.Second
)

// Server identifies a loopback Antigravity language server and its CSRF token.
// Token must never be logged, printed, or returned in error text.
type Server struct {
	Address string
	Token   string
}

// Link stores an agy process's active conversation and loopback agentapi
// hand-over in a 0600 file keyed by PID under the Commentry state directory.
type Link struct {
	PID            int    `json:"pid"`
	ConversationID string `json:"conversation_id"`
	Address        string `json:"address"`
	Token          string `json:"token"`
	Project        string `json:"project"`
	LinkedAt       string `json:"linked_at"`
}

// LinkSummary reports a saved hand-over without exposing its CSRF token.
type LinkSummary struct {
	PID            int    `json:"pid"`
	ConversationID string `json:"conversation_id"`
	Address        string `json:"address"`
	Project        string `json:"project"`
	LinkedAt       string `json:"linked_at"`
}

// Ancestor describes one process in the parent process chain.
type Ancestor struct {
	PID  int
	Args []string
}

// Summary returns a token-free view of the link safe for CLI output.
func (l Link) Summary() LinkSummary {
	return LinkSummary{
		PID:            l.PID,
		ConversationID: l.ConversationID,
		Address:        l.Address,
		Project:        l.Project,
		LinkedAt:       l.LinkedAt,
	}
}

// Server returns the loopback server descriptor for this link.
func (l Link) Server() Server {
	return Server{Address: l.Address, Token: l.Token}
}

// IsConversationID reports whether value is a canonical UUID string.
func IsConversationID(value string) bool {
	if len(value) != 36 {
		return false
	}
	for i := range len(value) {
		ch := value[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if ch != '-' {
				return false
			}
			continue
		}
		if !isHexDigit(ch) {
			return false
		}
	}
	return true
}

func isHexDigit(ch byte) bool {
	return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')
}

// LoopbackAddress validates and normalizes a local Antigravity language server
// host:port address, rejecting any non-loopback host.
func LoopbackAddress(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "http://")
	trimmed = strings.TrimPrefix(trimmed, "https://")
	trimmed = strings.TrimSuffix(trimmed, "/")
	host, portStr, err := net.SplitHostPort(trimmed)
	if err != nil {
		return "", false
	}
	if host != "localhost" && host != "127.0.0.1" && host != "::1" {
		return "", false
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port >= 65536 {
		return "", false
	}
	if host == "::1" {
		return fmt.Sprintf("[::1]:%d", port), true
	}
	return fmt.Sprintf("%s:%d", host, port), true
}

// IsToken reports whether value is a bounded printable ASCII CSRF token.
func IsToken(value string) bool {
	if len(value) < 8 || len(value) > 512 {
		return false
	}
	for i := range len(value) {
		if value[i] < 0x21 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

// PIDAlive reports whether a local OS process still exists.
func PIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// LinksDir returns the private directory storing agy CLI hand-over files.
func LinksDir(stateDir string) string {
	return filepath.Join(stateDir, linksDirName)
}

func linkFilePath(stateDir string, pid int) (string, error) {
	if pid <= 0 {
		return "", fmt.Errorf("invalid agy PID %d", pid)
	}
	return filepath.Join(LinksDir(stateDir), strconv.Itoa(pid)+".json"), nil
}

// SaveLink validates and atomically writes a PID-keyed agy hand-over file with
// 0600 permissions while pruning links whose agy process has exited.
func SaveLink(stateDir string, link Link) (Link, error) {
	normalized, err := normalizeLink(link)
	if err != nil {
		return Link{}, err
	}
	path, err := linkFilePath(stateDir, normalized.PID)
	if err != nil {
		return Link{}, err
	}
	dir := LinksDir(stateDir)
	lockPath := filepath.Join(dir, linksLockName)
	err = inbox.WithFileLock(lockPath, func() error {
		// #nosec G302 -- Directory requires owner execute bit (0700) for traversal.
		if chmodErr := os.Chmod(dir, 0o700); chmodErr != nil {
			return chmodErr
		}
		pruneDeadLinksLocked(dir, normalized.PID)
		return writeLinkAtomic(path, normalized)
	})
	if err != nil {
		return Link{}, err
	}
	return normalized, nil
}

// LoadLink returns the live hand-over for pid, pruning it if the process has
// exited. Missing links return (nil, nil).
func LoadLink(stateDir string, pid int) (*Link, error) {
	if pid <= 0 {
		return nil, nil
	}
	path, err := linkFilePath(stateDir, pid)
	if err != nil {
		return nil, err
	}
	link, ok := readValidLink(path)
	if !ok {
		return nil, nil
	}
	if !PIDAlive(link.PID) {
		_ = os.Remove(path)
		return nil, nil
	}
	return &link, nil
}

// LinkFromEnv reads ANTIGRAVITY_* variables from the current agent shell,
// rejects print-mode runs, and writes a 0600 PID-keyed hand-over file.
func LinkFromEnv(ctx context.Context, stateDir, project string) (Link, error) {
	return linkFromEnvWith(ctx, stateDir, project, os.Getenv, func() []Ancestor {
		return walkAncestors(ctx, os.Getppid())
	})
}

func linkFromEnvWith(
	ctx context.Context,
	stateDir, project string,
	getenv func(string) string,
	ancestors func() []Ancestor,
) (Link, error) {
	conversationID := strings.TrimSpace(getenv("ANTIGRAVITY_CONVERSATION_ID"))
	address, addrOK := LoopbackAddress(getenv("ANTIGRAVITY_LS_ADDRESS"))
	token := getenv("ANTIGRAVITY_CSRF_TOKEN")
	if !IsConversationID(conversationID) || !addrOK || !IsToken(token) {
		return Link{}, fmt.Errorf("run this inside an agy session: missing or invalid ANTIGRAVITY_CONVERSATION_ID, ANTIGRAVITY_LS_ADDRESS, or ANTIGRAVITY_CSRF_TOKEN")
	}
	above := ancestors()
	if hasPrintRun(above) {
		return Link{}, fmt.Errorf("non-interactive agy print runs (-p/--print/--prompt) exit after one turn and cannot be linked")
	}
	pid := agyAncestorPID(above)
	if pid <= 0 {
		return Link{}, fmt.Errorf("could not locate enclosing agy process PID")
	}
	canonical, err := inbox.Project(ctx, project)
	if err != nil {
		return Link{}, err
	}
	dir, err := inbox.StateDir(stateDir)
	if err != nil {
		return Link{}, err
	}
	return SaveLink(dir, Link{
		PID:            pid,
		ConversationID: strings.ToLower(conversationID),
		Address:        address,
		Token:          token,
		Project:        canonical,
	})
}

// SyncHookConversation updates the active conversation ID on an already-linked
// agy process from a PreInvocation hook payload. Unlinked PIDs are a no-op.
func SyncHookConversation(ctx context.Context, stateDir, conversationID, cwd string) (bool, error) {
	return syncHookWith(ctx, stateDir, conversationID, cwd, func() []Ancestor {
		return walkAncestors(ctx, os.Getppid())
	})
}

func syncHookWith(
	ctx context.Context,
	stateDir, conversationID, cwd string,
	ancestors func() []Ancestor,
) (bool, error) {
	id := strings.ToLower(strings.TrimSpace(conversationID))
	if !IsConversationID(id) {
		return false, nil
	}
	pid := agyAncestorPID(ancestors())
	if pid <= 0 {
		return false, nil
	}
	dir, err := inbox.StateDir(stateDir)
	if err != nil {
		return false, err
	}
	path, err := linkFilePath(dir, pid)
	if err != nil {
		return false, err
	}
	if _, statErr := os.Stat(path); errors.Is(statErr, os.ErrNotExist) {
		return false, nil
	}
	return updateLinkedConversation(ctx, dir, path, id, cwd)
}

func updateLinkedConversation(ctx context.Context, dir, path, id, cwd string) (bool, error) {
	updated := false
	lockPath := filepath.Join(LinksDir(dir), linksLockName)
	err := inbox.WithFileLock(lockPath, func() error {
		link, ok := readValidLink(path)
		if !ok || !PIDAlive(link.PID) {
			return nil
		}
		nextProject := resolveHookProject(ctx, cwd, link.Project)
		if link.ConversationID == id && link.Project == nextProject {
			return nil
		}
		link.ConversationID = id
		link.Project = nextProject
		link.LinkedAt = time.Now().UTC().Format(time.RFC3339Nano)
		if writeErr := writeLinkAtomic(path, link); writeErr != nil {
			return writeErr
		}
		updated = true
		return nil
	})
	return updated, err
}

func resolveHookProject(ctx context.Context, cwd, fallback string) string {
	if strings.TrimSpace(cwd) == "" {
		return fallback
	}
	if resolved, err := inbox.Project(ctx, cwd); err == nil {
		return resolved
	}
	return fallback
}

func normalizeLink(link Link) (Link, error) {
	if link.PID <= 0 {
		return Link{}, fmt.Errorf("invalid agy PID")
	}
	id := strings.ToLower(strings.TrimSpace(link.ConversationID))
	if !IsConversationID(id) {
		return Link{}, fmt.Errorf("invalid ANTIGRAVITY_CONVERSATION_ID")
	}
	address, ok := LoopbackAddress(link.Address)
	if !ok {
		return Link{}, fmt.Errorf("invalid loopback ANTIGRAVITY_LS_ADDRESS")
	}
	if !IsToken(link.Token) {
		return Link{}, fmt.Errorf("invalid ANTIGRAVITY_CSRF_TOKEN")
	}
	project := canonicalPath(link.Project)
	if project == "" || project == "." {
		return Link{}, fmt.Errorf("project directory is required")
	}
	linkedAt := link.LinkedAt
	if linkedAt == "" {
		linkedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	return Link{
		PID:            link.PID,
		ConversationID: id,
		Address:        address,
		Token:          link.Token,
		Project:        project,
		LinkedAt:       linkedAt,
	}, nil
}

func canonicalPath(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if realPath, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(realPath)
	}
	return cleaned
}

func writeLinkAtomic(path string, link Link) error {
	raw, err := json.MarshalIndent(link, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), ".agy-link-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func readValidLink(path string) (Link, bool) {
	// #nosec G304 G703 -- path is inside the Commentry state directory's agy-links folder.
	raw, err := os.ReadFile(path)
	if err != nil {
		return Link{}, false
	}
	var parsed Link
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return Link{}, false
	}
	normalized, err := normalizeLink(parsed)
	if err != nil {
		return Link{}, false
	}
	return normalized, true
}

func pruneDeadLinksLocked(dir string, keepPID int) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		stem := strings.TrimSuffix(entry.Name(), ".json")
		pid, err := strconv.Atoi(stem)
		if err != nil || pid <= 0 {
			// Remove legacy non-PID link files (e.g. UUID-named files).
			_ = os.Remove(path)
			continue
		}
		if pid != keepPID && !PIDAlive(pid) {
			_ = os.Remove(path)
		}
	}
}

func isAgyPrintArgs(args []string) bool {
	if len(args) == 0 || filepath.Base(args[0]) != "agy" {
		return false
	}
	for _, arg := range args[1:] {
		if arg == "--" {
			return false
		}
		flag, _, _ := strings.Cut(arg, "=")
		if flag == "-p" || flag == "--print" || flag == "--prompt" {
			return true
		}
	}
	return false
}

func hasPrintRun(ancestors []Ancestor) bool {
	for _, one := range ancestors {
		if isAgyPrintArgs(one.Args) {
			return true
		}
	}
	return false
}

func agyAncestorPID(ancestors []Ancestor) int {
	for _, one := range ancestors {
		if len(one.Args) > 0 && filepath.Base(one.Args[0]) == "agy" {
			return one.PID
		}
	}
	return 0
}

func walkAncestors(ctx context.Context, startPID int) []Ancestor {
	ancestors := make([]Ancestor, 0, maxAncestors)
	pid := startPID
	for range maxAncestors {
		if pid <= 1 {
			break
		}
		parentPID, args, ok := readProcess(ctx, pid)
		if !ok {
			break
		}
		ancestors = append(ancestors, Ancestor{PID: pid, Args: args})
		if parentPID == pid {
			break
		}
		pid = parentPID
	}
	return ancestors
}

func readProcess(ctx context.Context, pid int) (int, []string, bool) {
	callCtx, cancel := context.WithTimeout(ctx, psCallTimeout)
	defer cancel()
	// #nosec G204 -- ps arguments are fixed; pid is a validated positive integer.
	out, err := exec.CommandContext(callCtx, "ps", "-o", "ppid=,command=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return 0, nil, false
	}
	fields := strings.Fields(string(out))
	if len(fields) < 2 {
		return 0, nil, false
	}
	ppid, err := strconv.Atoi(fields[0])
	if err != nil {
		return 0, nil, false
	}
	return ppid, fields[1:], true
}
