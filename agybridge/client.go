package agybridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	probeTimeout = 5 * time.Second
	sendTimeout  = 30 * time.Second
	maxErrorLen  = 300
)

// Metadata holds the verified metadata returned by agentapi
// get-conversation-metadata.
type Metadata struct {
	RootConversationID string
	WorkspaceURIs      []string
}

// HomeDir returns the user's home directory, respecting COMMENTRY_AGY_HOME
// for isolated tests.
func HomeDir() string {
	if override := strings.TrimSpace(os.Getenv("COMMENTRY_AGY_HOME")); override != "" {
		return override
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

// FindClient locates the local agentapi executable invocation.
func FindClient(homeDir, product string) ([]string, error) {
	if override := strings.TrimSpace(os.Getenv("COMMENTRY_AGY_CLIENT")); override != "" {
		return []string{override}, nil
	}
	if homeDir != "" {
		for _, dir := range productDataDirs(product) {
			candidate := filepath.Join(homeDir, ".gemini", dir, "bin", "agentapi")
			if isExecutableFile(candidate) {
				return []string{candidate}, nil
			}
		}
	}
	if agyPath, err := exec.LookPath("agy"); err == nil {
		return []string{agyPath, "agentapi"}, nil
	}
	if homeDir != "" {
		localAgy := filepath.Join(homeDir, ".local", "bin", "agy")
		if isExecutableFile(localAgy) {
			return []string{localAgy, "agentapi"}, nil
		}
	}
	if runtime.GOOS == "darwin" {
		const appServer = "/Applications/Antigravity.app/Contents/Resources/bin/language_server"
		if isExecutableFile(appServer) {
			return []string{appServer, "agentapi"}, nil
		}
	}
	return nil, fmt.Errorf("agentapi client not found; ensure agy is installed on PATH")
}

func productDataDirs(product string) []string {
	switch product {
	case "app":
		return []string{dataDirApp, dataDirCLI, dataDirIDE}
	case "ide":
		return []string{dataDirIDE, dataDirCLI, dataDirApp}
	default:
		return []string{dataDirCLI, dataDirApp, dataDirIDE}
	}
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}

// Probe verifies that server still holds conversationID by calling
// agentapi get-conversation-metadata.
func Probe(ctx context.Context, server Server, conversationID string) (Metadata, error) {
	id := strings.ToLower(strings.TrimSpace(conversationID))
	if !IsConversationID(id) {
		return Metadata{}, fmt.Errorf("invalid agy conversation ID %q", conversationID)
	}
	out, err := runAgentAPI(ctx, server, probeTimeout, "get-conversation-metadata", id)
	if err != nil {
		return Metadata{}, err
	}
	return parseMetadataResponse(out, server.Token)
}

// Send verifies conversationID with Probe and then submits text through
// agentapi send-message. Probing first is required because send-message exits
// zero even for unknown conversation IDs.
func Send(ctx context.Context, server Server, conversationID, text string) error {
	id := strings.ToLower(strings.TrimSpace(conversationID))
	if !IsConversationID(id) {
		return fmt.Errorf("invalid agy conversation ID %q", conversationID)
	}
	if strings.TrimSpace(text) == "" {
		return fmt.Errorf("delivery text must not be empty")
	}
	if _, err := Probe(ctx, server, id); err != nil {
		return fmt.Errorf("agy conversation unavailable before send: %w", err)
	}
	out, err := runAgentAPI(ctx, server, sendTimeout, "send-message", id, text)
	if err != nil {
		return fmt.Errorf("agy send-message failed or acceptance is unknown; inspect before notifying again: %w", err)
	}
	if err := validateSendResponse(out, server.Token); err != nil {
		return fmt.Errorf("agy send-message receipt missing or rejected; inspect before notifying again: %w", err)
	}
	return nil
}

func runAgentAPI(ctx context.Context, server Server, timeout time.Duration, args ...string) ([]byte, error) {
	address, ok := LoopbackAddress(server.Address)
	if !ok {
		return nil, fmt.Errorf("refusing non-loopback agy server address")
	}
	if !IsToken(server.Token) {
		return nil, fmt.Errorf("invalid agy server token")
	}
	client, err := FindClient(HomeDir(), server.Product)
	if err != nil {
		return nil, err
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	fullArgs := append(append([]string{}, client[1:]...), args...)
	// #nosec G204 -- client is resolved from local Antigravity paths or PATH; arguments are passed directly without a shell.
	cmd := exec.CommandContext(callCtx, client[0], fullArgs...)
	cmd.Env = agentAPIEnv(os.Environ(), address, server.Token)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if runErr := cmd.Run(); runErr != nil {
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("agentapi timed out")
		}
		detail := scrubErrorText(strings.TrimSpace(stderr.String()), server.Token)
		if detail == "" {
			detail = scrubErrorText(runErr.Error(), server.Token)
		}
		return nil, fmt.Errorf("%s", detail)
	}
	return stdout.Bytes(), nil
}

func agentAPIEnv(base []string, address, token string) []string {
	filtered := make([]string, 0, len(base)+2)
	for _, kv := range base {
		if strings.HasPrefix(kv, "ANTIGRAVITY_LS_ADDRESS=") || strings.HasPrefix(kv, "ANTIGRAVITY_CSRF_TOKEN=") {
			continue
		}
		filtered = append(filtered, kv)
	}
	filtered = append(filtered,
		"ANTIGRAVITY_LS_ADDRESS="+address,
		"ANTIGRAVITY_CSRF_TOKEN="+token,
	)
	return filtered
}

func parseMetadataResponse(raw []byte, token string) (Metadata, error) {
	var envelope struct {
		Response *struct {
			ConversationMetadata *struct {
				Metadata *struct {
					RootConversationID string   `json:"rootConversationId"`
					WorkspaceURIs      []string `json:"workspaceUris"`
				} `json:"metadata"`
			} `json:"conversationMetadata"`
		} `json:"response"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return Metadata{}, fmt.Errorf("invalid agentapi metadata response: %s", scrubErrorText(err.Error(), token))
	}
	if envelope.Error != nil {
		return Metadata{}, fmt.Errorf("agentapi metadata error: %s", scrubErrorText(fmt.Sprint(envelope.Error), token))
	}
	if envelope.Response == nil || envelope.Response.ConversationMetadata == nil {
		return Metadata{}, fmt.Errorf("conversation not found")
	}
	meta := Metadata{}
	if inner := envelope.Response.ConversationMetadata.Metadata; inner != nil {
		meta.RootConversationID = inner.RootConversationID
		meta.WorkspaceURIs = append([]string{}, inner.WorkspaceURIs...)
	}
	return meta, nil
}

func validateSendResponse(raw []byte, token string) error {
	var envelope struct {
		Response map[string]json.RawMessage `json:"response"`
		Error    any                        `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return fmt.Errorf("invalid agentapi send response: %s", scrubErrorText(err.Error(), token))
	}
	if envelope.Error != nil {
		return fmt.Errorf("%s", scrubErrorText(fmt.Sprint(envelope.Error), token))
	}
	if _, ok := envelope.Response["sendMessage"]; !ok {
		return fmt.Errorf("missing sendMessage receipt")
	}
	return nil
}

func scrubErrorText(text, token string) string {
	cleaned := text
	if token != "" {
		cleaned = strings.ReplaceAll(cleaned, token, "...")
	}
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if len(cleaned) > maxErrorLen {
		return cleaned[:maxErrorLen]
	}
	return cleaned
}
