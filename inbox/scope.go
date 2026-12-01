package inbox

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	overridesFilename     = "overrides.json"
	overridesLockFilename = "overrides.json.lock"
	stateFileVersion      = 1
)

// ProjectOverride explicitly binds a local checkout to a remote project (and
// optional worktree) instead of relying solely on Git-derived keys.
type ProjectOverride struct {
	ProjectID  string `json:"project_id"`
	WorktreeID string `json:"worktree_id,omitempty"`
	Name       string `json:"name,omitempty"`
}

// Scope describes the pure-local identity of a checkout and its state path.
type Scope struct {
	Project   string           `json:"project"`
	Directory string           `json:"directory"`
	Checkout  GitScope         `json:"checkout"`
	Override  *ProjectOverride `json:"override,omitempty"`
}

type overrideFile struct {
	Version   int                        `json:"version"`
	Overrides map[string]ProjectOverride `json:"overrides"`
}

// LocalCheckout resolves a Git checkout or directory to stable opaque keys.
func LocalCheckout(ctx context.Context, dir string) (GitScope, error) {
	git, err := CheckoutGitScope(ctx, dir)
	if err != nil {
		return GitScope{}, err
	}
	if git != nil {
		return *git, nil
	}
	return GitScope{
		RepoKey:     fmt.Sprintf("%x", sha256.Sum256([]byte("directory:"+dir))),
		WorktreeKey: fmt.Sprintf("%x", sha256.Sum256([]byte("checkout:"+dir))),
		Name:        filepath.Base(dir),
	}, nil
}

func resolveCheckoutScope(ctx context.Context, projectDir, stateDir string) (Scope, error) {
	canonical, err := Project(ctx, projectDir)
	if err != nil {
		return Scope{}, err
	}
	dir, err := StateDir(stateDir)
	if err != nil {
		return Scope{}, err
	}
	checkout, err := LocalCheckout(ctx, canonical)
	if err != nil {
		return Scope{}, err
	}
	return Scope{Project: canonical, Directory: dir, Checkout: checkout}, nil
}

// ResolveScope computes the canonical checkout path, local state directory,
// Git/directory keys, and any explicit local project override.
func ResolveScope(ctx context.Context, projectDir, stateDir string) (Scope, error) {
	scope, err := resolveCheckoutScope(ctx, projectDir, stateDir)
	if err != nil {
		return Scope{}, err
	}
	data, err := readOverrides(scope.Directory)
	if err != nil {
		return Scope{}, err
	}
	if ov, ok := data.Overrides[scope.Checkout.WorktreeKey]; ok {
		scope.Override = &ov
	}
	return scope, nil
}

// BindScope persists an explicit project override for a checkout in
// <stateDir>/overrides.json and returns the resulting Scope.
func BindScope(ctx context.Context, projectDir, stateDir string, override ProjectOverride) (Scope, error) {
	override.ProjectID = strings.TrimSpace(override.ProjectID)
	override.WorktreeID = strings.TrimSpace(override.WorktreeID)
	override.Name = strings.TrimSpace(override.Name)
	if override.ProjectID == "" {
		return Scope{}, errors.New("project_id is required to bind a checkout override")
	}
	scope, err := resolveCheckoutScope(ctx, projectDir, stateDir)
	if err != nil {
		return Scope{}, err
	}
	lockPath := filepath.Join(scope.Directory, overridesLockFilename)
	err = WithFileLock(lockPath, func() error {
		data, readErr := readOverrides(scope.Directory)
		if readErr != nil {
			return readErr
		}
		data.Overrides[scope.Checkout.WorktreeKey] = override
		return writeOverrides(scope.Directory, data)
	})
	if err != nil {
		return Scope{}, err
	}
	scope.Override = &override
	return scope, nil
}

// UnbindScope removes any explicit project override for a checkout in
// <stateDir>/overrides.json and returns the resulting Scope.
func UnbindScope(ctx context.Context, projectDir, stateDir string) (Scope, error) {
	scope, err := resolveCheckoutScope(ctx, projectDir, stateDir)
	if err != nil {
		return Scope{}, err
	}
	lockPath := filepath.Join(scope.Directory, overridesLockFilename)
	err = WithFileLock(lockPath, func() error {
		data, readErr := readOverrides(scope.Directory)
		if readErr != nil {
			return readErr
		}
		if _, existed := data.Overrides[scope.Checkout.WorktreeKey]; !existed {
			return nil
		}
		delete(data.Overrides, scope.Checkout.WorktreeKey)
		return writeOverrides(scope.Directory, data)
	})
	if err != nil {
		return Scope{}, err
	}
	scope.Override = nil
	return scope, nil
}

func readOverrides(stateDir string) (overrideFile, error) {
	empty := overrideFile{Version: stateFileVersion, Overrides: map[string]ProjectOverride{}}
	file := filepath.Join(stateDir, overridesFilename)
	// #nosec G304 G703 -- stateDir is user-configured; filename is a fixed constant.
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	var parsed overrideFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return empty, fmt.Errorf("invalid Commentry overrides file %s: %w", file, err)
	}
	if parsed.Overrides == nil {
		parsed.Overrides = map[string]ProjectOverride{}
	}
	if parsed.Version == 0 {
		parsed.Version = stateFileVersion
	}
	return parsed, nil
}

func writeOverrides(stateDir string, data overrideFile) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	data.Version = stateFileVersion
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return writeFileAtomic(filepath.Join(stateDir, overridesFilename), raw)
}

// WriteFileAtomic writes data via a temporary file in the target directory so
// concurrent readers never observe partial state files.
func WriteFileAtomic(target string, data []byte) error {
	return writeFileAtomic(target, data)
}

func writeFileAtomic(target string, data []byte) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".commentry-*.tmp")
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
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}
