package inbox

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/corymhall/commentry.nvim/executor"
)

// Store routes local delivery operations to Executor.
type Store struct {
	remote *executor.Client
}

// DefaultDirectory matches Neovim's default data directory on Unix systems.
func DefaultDirectory() (string, error) {
	if directory := os.Getenv("COMMENTRY_INBOX_DIR"); directory != "" {
		return directory, nil
	}
	base := os.Getenv("XDG_DATA_HOME")
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		base = filepath.Join(home, ".local", "share")
	}
	app := os.Getenv("NVIM_APPNAME")
	if app == "" {
		app = "nvim"
	}
	return filepath.Join(base, app, "commentry", "inbox"), nil
}

// Open connects local delivery to the app selected by Executor's CLI.
func Open(directory string) *Store {
	return &Store{remote: &executor.Client{Directory: directory}}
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
