package inbox

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	hostFilename     = "host.json"
	hostLockFilename = "host.json.lock"
)

// HostConfig describes the resolved Executor origin for Commentry and where it
// came from.
type HostConfig struct {
	Host      string `json:"host,omitempty"`
	Source    string `json:"source"`
	Pinned    string `json:"pinned,omitempty"`
	Directory string `json:"directory"`
}

type hostFile struct {
	Version int    `json:"version"`
	Host    string `json:"host"`
}

// EffectiveArg returns the origin argument to pass to `executor mcp --host`,
// or empty when Commentry should defer to Executor's own host resolution.
func (c HostConfig) EffectiveArg() string {
	switch c.Source {
	case "flag", "env:COMMENTRY_EXECUTOR_HOST", "file":
		return c.Host
	default:
		return ""
	}
}

// NormalizeHost validates and normalizes an Executor HTTP(S) origin.
func NormalizeHost(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("executor host origin cannot be empty")
	}
	if strings.ContainsAny(trimmed, " \t\r\n") {
		return "", fmt.Errorf("invalid executor host origin %q: whitespace is not allowed", raw)
	}
	if strings.Contains(trimmed, "#") {
		return "", fmt.Errorf("invalid executor host origin %q: fragment is not allowed", raw)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid executor host origin %q: %w", raw, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("invalid executor host origin %q: scheme must be http or https", raw)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("invalid executor host origin %q: userinfo is not allowed", raw)
	}
	if err := validateHostPort(parsed, raw); err != nil {
		return "", err
	}
	if parsed.ForceQuery || parsed.RawQuery != "" {
		return "", fmt.Errorf("invalid executor host origin %q: query parameters are not allowed", raw)
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return "", fmt.Errorf("invalid executor host origin %q: path is not allowed", raw)
	}
	return scheme + "://" + parsed.Host, nil
}

func validateHostPort(parsed *url.URL, raw string) error {
	if parsed.Hostname() == "" {
		return fmt.Errorf("invalid executor host origin %q: hostname is required", raw)
	}
	if strings.HasSuffix(parsed.Host, ":") {
		return fmt.Errorf("invalid executor host origin %q: port cannot be empty", raw)
	}
	if port := parsed.Port(); port != "" {
		portNum, err := strconv.Atoi(port)
		if err != nil || portNum < 1 || portNum > 65535 {
			return fmt.Errorf("invalid executor host origin %q: port must be between 1 and 65535", raw)
		}
	}
	return nil
}

// ResolveHost resolves Commentry's Executor origin according to precedence:
// explicit flag > COMMENTRY_EXECUTOR_HOST > <stateDir>/host.json >
// EXECUTOR_HOST > Executor CLI default.
func ResolveHost(explicit, stateDir string) (HostConfig, error) {
	dir, err := StateDir(stateDir)
	if err != nil {
		return HostConfig{}, err
	}
	pinned, fileErr := readHostFile(dir)
	cfg := HostConfig{
		Pinned:    pinned,
		Directory: dir,
	}
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		host, err := NormalizeHost(trimmed)
		if err != nil {
			return HostConfig{}, err
		}
		cfg.Host = host
		cfg.Source = "flag"
		return cfg, nil
	}
	if envHost := strings.TrimSpace(os.Getenv("COMMENTRY_EXECUTOR_HOST")); envHost != "" {
		host, err := NormalizeHost(envHost)
		if err != nil {
			return HostConfig{}, fmt.Errorf("invalid COMMENTRY_EXECUTOR_HOST: %w", err)
		}
		cfg.Host = host
		cfg.Source = "env:COMMENTRY_EXECUTOR_HOST"
		return cfg, nil
	}
	if fileErr != nil {
		return HostConfig{}, fileErr
	}
	if pinned != "" {
		cfg.Host = pinned
		cfg.Source = "file"
		return cfg, nil
	}
	if execHost := strings.TrimSpace(os.Getenv("EXECUTOR_HOST")); execHost != "" {
		cfg.Host = execHost
		cfg.Source = "env:EXECUTOR_HOST"
		return cfg, nil
	}
	cfg.Source = "executor_default"
	return cfg, nil
}

// SetHost validates and stores a pinned Executor origin in host.json.
func SetHost(stateDir, rawHost string) (HostConfig, error) {
	host, err := NormalizeHost(rawHost)
	if err != nil {
		return HostConfig{}, err
	}
	dir, err := StateDir(stateDir)
	if err != nil {
		return HostConfig{}, err
	}
	lockPath := filepath.Join(dir, hostLockFilename)
	err = WithFileLock(lockPath, func() error {
		payload := hostFile{Version: stateFileVersion, Host: host}
		raw, marshalErr := json.MarshalIndent(payload, "", "  ")
		if marshalErr != nil {
			return marshalErr
		}
		raw = append(raw, '\n')
		return writeFileAtomic(filepath.Join(dir, hostFilename), raw)
	})
	if err != nil {
		return HostConfig{}, err
	}
	return ResolveHost("", dir)
}

// UnsetHost removes any pinned Executor origin from <stateDir>/host.json.
func UnsetHost(stateDir string) (HostConfig, error) {
	dir, err := StateDir(stateDir)
	if err != nil {
		return HostConfig{}, err
	}
	lockPath := filepath.Join(dir, hostLockFilename)
	err = WithFileLock(lockPath, func() error {
		removeErr := os.Remove(filepath.Join(dir, hostFilename))
		if errors.Is(removeErr, os.ErrNotExist) {
			return nil
		}
		return removeErr
	})
	if err != nil {
		return HostConfig{}, err
	}
	return ResolveHost("", dir)
}

func readHostFile(stateDir string) (string, error) {
	file := filepath.Join(stateDir, hostFilename)
	// #nosec G304 G703 -- stateDir is user-configured; filename is a fixed constant.
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var parsed hostFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", fmt.Errorf("invalid Commentry host file %s: %w", file, err)
	}
	host, err := NormalizeHost(parsed.Host)
	if err != nil {
		return "", fmt.Errorf("invalid Commentry host file %s: %w", file, err)
	}
	return host, nil
}
