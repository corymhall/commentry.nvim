// Package inbox resolves local checkout scopes and state paths.
package inbox

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// StateDir resolves the local Commentry state directory independent of
// NVIM_APPNAME. Precedence is explicit override (--directory),
// COMMENTRY_INBOX_DIR, $XDG_STATE_HOME/commentry, then
// ~/.local/state/commentry.
func StateDir(override string) (string, error) {
	if override != "" {
		return filepath.Abs(override)
	}
	if envDir := os.Getenv("COMMENTRY_INBOX_DIR"); envDir != "" {
		return filepath.Abs(envDir)
	}
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		base = filepath.Join(home, ".local", "state")
	}
	return filepath.Abs(filepath.Join(base, "commentry"))
}

// Project resolves a project directory to its Git root or canonical directory.
func Project(ctx context.Context, directory string) (string, error) {
	if directory == "" {
		var err error
		directory, err = os.Getwd()
		if err != nil {
			return "", err
		}
	}
	directory, err := filepath.Abs(directory)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(directory)
	if err == nil {
		directory = real
	}
	// #nosec G204 -- Git arguments are fixed; the directory is a separate argument.
	output, err := exec.CommandContext(ctx, "git", "-C", directory, "rev-parse", "--show-toplevel").Output()
	if err == nil {
		return strings.TrimSpace(string(output)), nil
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	return filepath.Clean(directory), nil
}
