// Package agybridge submits Commentry notifications to local Antigravity
// sessions through the agentapi CLI without using terminal paste.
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
	"sort"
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
	dataDirCLI    = "antigravity-cli"
	dataDirApp    = "antigravity"
	dataDirIDE    = "antigravity-ide"
)

// Server identifies a loopback Antigravity language server and its CSRF token.
// Token must never be logged, printed, or returned in error text.
type Server struct {
	Address string
	Token   string
	Product string
	Via     string
}

// Link stores a local agy CLI conversation hand-over in a 0600 file under the
// Commentry state directory.
type Link struct {
	ConversationID string `json:"conversation_id"`
	Address        string `json:"address"`
	Token          string `json:"token"`
	Project        string `json:"project"`
	PID            int    `json:"pid,omitempty"`
	Product        string `json:"product,omitempty"`
	LinkedAt       string `json:"linked_at"`
}

// LinkSummary reports a saved hand-over without exposing its CSRF token.
type LinkSummary struct {
	ConversationID string `json:"conversation_id"`
	Address        string `json:"address"`
	Project        string `json:"project"`
	PID            int    `json:"pid,omitempty"`
	Product        string `json:"product,omitempty"`
	LinkedAt       string `json:"linked_at"`
	Selected       bool   `json:"selected,omitempty"`
}

// Ancestor describes one process in the parent process chain.
type Ancestor struct {
	PID  int
	Args []string
}

// Summary returns a token-free view of the link safe for CLI output.
func (l Link) Summary() LinkSummary {
	return LinkSummary{
		ConversationID: l.ConversationID,
		Address:        l.Address,
		Project:        l.Project,
		PID:            l.PID,
		Product:        l.Product,
		LinkedAt:       l.LinkedAt,
	}
}

// Server returns the loopback server descriptor for this link.
func (l Link) Server() Server {
	product := l.Product
	if product == "" {
		product = "cli"
	}
	return Server{
		Address: l.Address,
		Token:   l.Token,
		Product: product,
		Via:     "link",
	}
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

func linkFilePath(stateDir, conversationID string) (string, error) {
	id := strings.ToLower(strings.TrimSpace(conversationID))
	if !IsConversationID(id) {
		return "", fmt.Errorf("invalid agy conversation ID %q", conversationID)
	}
	return filepath.Join(LinksDir(stateDir), id+".json"), nil
}

// SaveLink validates and atomically writes an agy hand-over file with 0600
// permissions while pruning links whose agy process has exited.
func SaveLink(stateDir string, link Link) (Link, error) {
	normalized, err := normalizeLink(link)
	if err != nil {
		return Link{}, err
	}
	path, err := linkFilePath(stateDir, normalized.ConversationID)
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
		pruneDeadLinksLocked(dir, normalized.ConversationID)
		raw, marshalErr := json.MarshalIndent(normalized, "", "  ")
		if marshalErr != nil {
			return marshalErr
		}
		raw = append(raw, '\n')
		return writeSecretFileAtomic(path, raw)
	})
	if err != nil {
		return Link{}, err
	}
	return normalized, nil
}

func normalizeLink(link Link) (Link, error) {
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
		linkedAt = time.Now().UTC().Format(time.RFC3339)
	}
	product := link.Product
	if product == "" {
		product = "cli"
	}
	return Link{
		ConversationID: id,
		Address:        address,
		Token:          link.Token,
		Project:        project,
		PID:            link.PID,
		Product:        product,
		LinkedAt:       linkedAt,
	}, nil
}

func writeSecretFileAtomic(path string, content []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".agy-link-*.tmp")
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
	if _, err := tmp.Write(content); err != nil {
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

// LoadLinks returns valid live links stored under stateDir, newest first, and
// removes links whose recorded agy PID has exited.
func LoadLinks(stateDir string) ([]Link, error) {
	dir := LinksDir(stateDir)
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return []Link{}, nil
	}
	if err != nil {
		return nil, err
	}
	links := make([]Link, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		link, ok := readValidLink(path)
		if !ok {
			continue
		}
		if link.PID > 0 && !PIDAlive(link.PID) {
			_ = os.Remove(path)
			continue
		}
		links = append(links, link)
	}
	sort.Slice(links, func(i, j int) bool {
		if links[i].LinkedAt != links[j].LinkedAt {
			return links[i].LinkedAt > links[j].LinkedAt
		}
		return links[i].ConversationID < links[j].ConversationID
	})
	return links, nil
}

// LoadLinksForProject returns live links matching the canonical checkout path.
func LoadLinksForProject(stateDir, project string) ([]Link, error) {
	links, err := LoadLinks(stateDir)
	if err != nil {
		return nil, err
	}
	canonical := canonicalPath(project)
	matched := make([]Link, 0, len(links))
	for _, link := range links {
		if canonicalPath(link.Project) == canonical {
			matched = append(matched, link)
		}
	}
	return matched, nil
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

// FindLink resolves a live link by exact conversation ID, or by project and
// agy PID when conversationID is empty.
func FindLink(stateDir, project, conversationID string, pid int) (*Link, error) {
	if conversationID != "" {
		path, err := linkFilePath(stateDir, conversationID)
		if err != nil {
			return nil, err
		}
		link, ok := readValidLink(path)
		if !ok {
			return nil, nil
		}
		if link.PID > 0 && !PIDAlive(link.PID) {
			_ = os.Remove(path)
			return nil, nil
		}
		return &link, nil
	}
	if pid <= 0 {
		return nil, nil
	}
	links, err := LoadLinksForProject(stateDir, project)
	if err != nil {
		return nil, err
	}
	for _, link := range links {
		if link.PID == pid {
			found := link
			return &found, nil
		}
	}
	return nil, nil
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

func pruneDeadLinksLocked(dir, keepID string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		link, ok := readValidLink(path)
		if !ok || link.ConversationID == keepID {
			continue
		}
		if link.PID > 0 && !PIDAlive(link.PID) {
			_ = os.Remove(path)
		}
	}
}

// LoadHubs reads live Antigravity App and IDE daemon hub files under homeDir.
func LoadHubs(homeDir string) []Server {
	if homeDir == "" {
		return nil
	}
	type candidate struct {
		server Server
		mod    time.Time
	}
	var found []candidate
	for _, spec := range []struct{ product, dir string }{
		{product: "app", dir: dataDirApp},
		{product: "ide", dir: dataDirIDE},
	} {
		daemonDir := filepath.Join(homeDir, ".gemini", spec.dir, "daemon")
		entries, err := os.ReadDir(daemonDir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() || !isHubFilename(entry.Name()) {
				continue
			}
			srv, mod, ok := readHubFile(filepath.Join(daemonDir, entry.Name()), spec.product)
			if ok {
				found = append(found, candidate{server: srv, mod: mod})
			}
		}
	}
	sort.Slice(found, func(i, j int) bool {
		return found[i].mod.After(found[j].mod)
	})
	servers := make([]Server, 0, len(found))
	for _, item := range found {
		servers = append(servers, item.server)
	}
	return servers
}

func isHubFilename(name string) bool {
	if !strings.HasPrefix(name, "hub_") || !strings.HasSuffix(name, ".json") {
		return false
	}
	digits := strings.TrimSuffix(strings.TrimPrefix(name, "hub_"), ".json")
	if digits == "" {
		return false
	}
	for i := range len(digits) {
		if digits[i] < '0' || digits[i] > '9' {
			return false
		}
	}
	return true
}

func readHubFile(path, product string) (Server, time.Time, bool) {
	info, err := os.Stat(path)
	if err != nil {
		return Server{}, time.Time{}, false
	}
	// #nosec G304 G703 -- path is a validated hub_<port>.json under the user's .gemini daemon dir.
	raw, err := os.ReadFile(path)
	if err != nil {
		return Server{}, time.Time{}, false
	}
	var hub struct {
		PID       int    `json:"pid"`
		HTTPPort  int    `json:"httpPort"`
		CSRFToken string `json:"csrfToken"`
	}
	if err := json.Unmarshal(raw, &hub); err != nil {
		return Server{}, time.Time{}, false
	}
	address, ok := LoopbackAddress(fmt.Sprintf("localhost:%d", hub.HTTPPort))
	if !ok || !IsToken(hub.CSRFToken) || !PIDAlive(hub.PID) {
		return Server{}, time.Time{}, false
	}
	return Server{
		Address: address,
		Token:   hub.CSRFToken,
		Product: product,
		Via:     "hub",
	}, info.ModTime(), true
}

// LinkFromEnv reads ANTIGRAVITY_* variables from the current agent shell,
// rejects print-mode runs, and writes a 0600 hand-over link file.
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
	canonical, err := inbox.Project(ctx, project)
	if err != nil {
		return Link{}, err
	}
	dir, err := inbox.StateDir(stateDir)
	if err != nil {
		return Link{}, err
	}
	link := Link{
		ConversationID: strings.ToLower(conversationID),
		Address:        address,
		Token:          token,
		Project:        canonical,
		PID:            agyAncestorPID(above),
		Product:        productFromDataDir(getenv("ANTIGRAVITY_APP_DATA_DIR")),
	}
	return SaveLink(dir, link)
}

func productFromDataDir(dataDir string) string {
	switch filepath.Base(strings.TrimRight(dataDir, "/\\")) {
	case dataDirApp:
		return "app"
	case dataDirIDE:
		return "ide"
	default:
		return "cli"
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
