package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/corymhall/commentry.nvim/inbox"
)

const (
	targetsFilename     = "targets.json"
	targetsLockFilename = "targets.json.lock"
	targetFileVersion   = 1
)

type targetFile struct {
	Version int               `json:"version"`
	Targets map[string]Target `json:"targets"`
}

func checkoutTargetKey(ctx context.Context, project string) (string, error) {
	checkout, err := inbox.LocalCheckout(ctx, project)
	if err != nil {
		return "", err
	}
	return checkout.WorktreeKey, nil
}

func readTargets(stateDir string) (targetFile, error) {
	empty := targetFile{Version: targetFileVersion, Targets: map[string]Target{}}
	file := filepath.Join(stateDir, targetsFilename)
	// #nosec G304 G703 -- stateDir is user-configured; filename is a fixed constant.
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	var parsed targetFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return empty, fmt.Errorf("invalid Commentry targets file %s: %w", file, err)
	}
	if parsed.Targets == nil {
		parsed.Targets = map[string]Target{}
	}
	if parsed.Version == 0 {
		parsed.Version = targetFileVersion
	}
	return parsed, nil
}

func writeTargets(stateDir string, data targetFile) error {
	data.Version = targetFileVersion
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return inbox.WriteFileAtomic(filepath.Join(stateDir, targetsFilename), raw)
}

func loadTarget(ctx context.Context, stateDir, project string) (*Target, error) {
	key, err := checkoutTargetKey(ctx, project)
	if err != nil {
		return nil, err
	}
	data, err := readTargets(stateDir)
	if err != nil {
		return nil, err
	}
	target, ok := data.Targets[key]
	if !ok || target.ID == "" {
		return nil, nil
	}
	target.Project = project
	return &target, nil
}

func saveTarget(ctx context.Context, stateDir, project string, target Target) error {
	key, err := checkoutTargetKey(ctx, project)
	if err != nil {
		return err
	}
	lockPath := filepath.Join(stateDir, targetsLockFilename)
	return inbox.WithFileLock(lockPath, func() error {
		data, readErr := readTargets(stateDir)
		if readErr != nil {
			return readErr
		}
		target.Project = project
		data.Targets[key] = target
		return writeTargets(stateDir, data)
	})
}

func clearTarget(ctx context.Context, stateDir, project, expectedID string) error {
	key, err := checkoutTargetKey(ctx, project)
	if err != nil {
		return err
	}
	lockPath := filepath.Join(stateDir, targetsLockFilename)
	return inbox.WithFileLock(lockPath, func() error {
		data, readErr := readTargets(stateDir)
		if readErr != nil {
			return readErr
		}
		current, exists := data.Targets[key]
		if expectedID != "" && exists && current.ID != expectedID {
			return fmt.Errorf("selected target changed (%s != %s); refresh status before detaching", current.ID, expectedID)
		}
		if !exists {
			return nil
		}
		delete(data.Targets, key)
		return writeTargets(stateDir, data)
	})
}
