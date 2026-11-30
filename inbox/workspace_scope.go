package inbox

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/corymhall/commentry.nvim/executor"
)

// WorkspaceScope is the remote destination of a local checkout. An empty
// project means no conversation has been saved in that repo yet.
type WorkspaceScope struct {
	Workspace  string    `json:"workspace,omitempty"`
	ProjectID  string    `json:"project_id,omitempty"`
	Identity   string    `json:"identity,omitempty"`
	WorktreeID string    `json:"worktree_id,omitempty"`
	Checkout   *GitScope `json:"checkout,omitempty"`
}

// LocalCheckout resolves Git or a standalone directory to stable opaque keys.
func LocalCheckout(ctx context.Context, dir string) (*GitScope, error) {
	git, err := CheckoutGitScope(ctx, dir)
	if git != nil || err != nil {
		return git, err
	}
	return &GitScope{
		RepositoryKey: fmt.Sprintf("%x", sha256.Sum256([]byte("directory:"+dir))),
		WorktreeKey:   fmt.Sprintf("%x", sha256.Sum256([]byte("checkout:"+dir))),
		Name:          filepath.Base(dir),
	}, nil
}

// ResolveWorkspace honors an explicit local binding, then looks up the repo
// in the sole visible workspace. Only provisioning may create a workspace.
func ResolveWorkspace(ctx context.Context, checkout, directory string, provision bool) (WorkspaceScope, error) {
	if binding, err := readWorkspaceBinding(checkout); binding != nil || err != nil {
		if err != nil {
			return WorkspaceScope{}, err
		}
		return *binding, nil
	}
	keys, err := LocalCheckout(ctx, checkout)
	if err != nil {
		return WorkspaceScope{}, err
	}
	scope := WorkspaceScope{Checkout: keys}
	remote := executor.Client{Directory: directory}
	var list struct {
		Items []WorkspaceScope `json:"items"`
	}
	if err := remote.Call(ctx, "v2.workspaces.list", map[string]int{"limit": 2}, &list); err != nil {
		return WorkspaceScope{}, err
	}
	switch len(list.Items) {
	case 0:
		if !provision {
			return scope, nil
		}
		args := map[string]string{"name": "Commentry", "actor_name": "Owner", "key": "commentry-default-workspace"}
		var created WorkspaceScope
		if err := remote.Call(ctx, "v2.workspaces.create", args, &created); err != nil {
			return WorkspaceScope{}, err
		}
		scope.Workspace = created.Workspace
	case 1:
		scope.Workspace, scope.Identity = list.Items[0].Workspace, list.Items[0].Identity
	default:
		return WorkspaceScope{}, errors.New("choose a Commentry workspace and project with :Commentry inbox bind")
	}
	lookup := map[string]string{"workspace": scope.Workspace, "repository_key": keys.RepositoryKey, "worktree_key": keys.WorktreeKey}
	if scope.Identity != "" {
		lookup["identity"] = scope.Identity
	}
	var known WorkspaceScope
	if err := remote.Call(ctx, "v2.checkouts.lookup", lookup, &known); err != nil {
		return WorkspaceScope{}, err
	}
	scope.ProjectID, scope.WorktreeID = known.ProjectID, known.WorktreeID
	return scope, nil
}

func readWorkspaceBinding(checkout string) (*WorkspaceScope, error) {
	state := os.Getenv("XDG_STATE_HOME")
	if state == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		state = filepath.Join(home, ".local", "state")
	}
	app := os.Getenv("NVIM_APPNAME")
	if app == "" {
		app = "nvim"
	}
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode([]string{checkout}); err != nil {
		return nil, err
	}
	digest := sha256.Sum256(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
	file := filepath.Join(state, app, "commentry", "v2", fmt.Sprintf("binding-%x.json", digest))
	// #nosec G304 G703 -- The user configures this state directory. The checkout only contributes a fixed hexadecimal filename.
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var scope WorkspaceScope
	if err := json.Unmarshal(raw, &scope); err != nil || scope.Workspace == "" || scope.ProjectID == "" {
		return nil, fmt.Errorf("invalid Commentry workspace binding: %s", file)
	}
	return &scope, nil
}
