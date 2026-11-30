package inbox

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/url"
	"os/exec"
	"path"
	"strings"
)

// GitScope identifies a repository and checkout without exposing local Git
// paths or remote URLs.
type GitScope struct {
	RepositoryKey string `json:"repository_key"`
	WorktreeKey   string `json:"worktree_key"`
	Name          string `json:"name"`
}

// CheckoutGitScope reads local Git metadata without creating a project or
// contacting a remote. It returns nil outside a Git checkout.
func CheckoutGitScope(ctx context.Context, checkout string) (*GitScope, error) {
	gitDir, err := gitValue(ctx, checkout, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return nil, ctx.Err()
	}
	commonDir, err := gitValue(ctx, checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return nil, fmt.Errorf("resolve common Git directory: %w", err)
	}
	origin, _ := gitValue(ctx, checkout, "config", "--local", "--get", "remote.origin.url")
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	repository, name := "local:"+commonDir, path.Base(strings.TrimSuffix(commonDir, "/.git"))
	if remote := remoteRepository(origin); remote != "" {
		repository, name = "remote:"+remote, path.Base(remote)
	}
	return &GitScope{
		RepositoryKey: fmt.Sprintf("%x", sha256.Sum256([]byte(repository))),
		WorktreeKey:   fmt.Sprintf("%x", sha256.Sum256([]byte(gitDir))),
		Name:          name,
	}, nil
}

func gitValue(ctx context.Context, checkout string, args ...string) (string, error) {
	// #nosec G204 -- Callers supply fixed Git arguments; the checkout is a separate argument.
	output, err := exec.CommandContext(ctx, "git", append([]string{"-C", checkout}, args...)...).Output()
	return strings.TrimSpace(string(output)), err
}

// remoteRepository normalizes common network clone spellings. Host aliases,
// explicit custom ports and case-sensitive repository paths stay distinct.
func remoteRepository(remote string) string {
	host, repo := remoteLocation(remote)
	repo = strings.TrimSuffix(strings.Trim(repo, "/"), ".git")
	if host == "" || repo == "" || strings.ContainsAny(host+repo, "\t\r\n?#\\") || path.Clean(repo) != repo || repo == "." || repo == ".." || strings.HasPrefix(repo, "../") {
		return ""
	}
	return strings.ToLower(host) + "/" + repo
}

func remoteLocation(remote string) (string, string) {
	if !strings.Contains(remote, "://") {
		host, repo, ok := strings.Cut(remote, ":")
		if !ok || strings.ContainsAny(host, "/\\ ") {
			return "", ""
		}
		if _, server, hasUser := strings.Cut(host, "@"); hasUser {
			host = server
		}
		return host, repo
	}
	u, err := url.Parse(remote)
	if err != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", ""
	}
	if port, ok := defaultGitPort(u.Scheme); ok && (u.Port() == "" || u.Port() == port) {
		return u.Hostname(), u.EscapedPath()
	} else if ok {
		return u.Host, u.EscapedPath()
	}
	return "", ""
}

func defaultGitPort(scheme string) (string, bool) {
	switch scheme {
	case "ssh":
		return "22", true
	case "https":
		return "443", true
	case "http":
		return "80", true
	case "git":
		return "9418", true
	default:
		return "", false
	}
}
