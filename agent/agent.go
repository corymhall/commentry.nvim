package agent

import (
	"context"
	"fmt"

	"github.com/corymhall/commentry.nvim/inbox"
)

// Discover lists live agent sessions for a checkout across harnesses.
func Discover(ctx context.Context, project string) (Discovery, error) {
	return DiscoverIn(ctx, "", project)
}

// DiscoverIn lists live agent sessions for a checkout using stateDir for local
// harness links.
func DiscoverIn(ctx context.Context, stateDir, project string) (Discovery, error) {
	return discoverWith(ctx, defaultHarnesses(), stateDir, project)
}

func discoverWith(ctx context.Context, harnesses []Harness, stateDir, project string) (Discovery, error) {
	canonical, dir, err := resolvePaths(ctx, stateDir, project)
	if err != nil {
		return Discovery{}, err
	}
	combined := Discovery{Sessions: []Target{}, Errors: []string{}}
	seen := map[string]struct{}{}
	for _, h := range harnesses {
		found, discoverErr := h.Discover(ctx, canonical, dir)
		if discoverErr != nil {
			combined.Errors = append(combined.Errors, discoverErr.Error())
			continue
		}
		for _, session := range found.Sessions {
			if _, dup := seen[session.ID]; dup {
				continue
			}
			if mergeLinkedAgyWithRex(dir, canonical, &combined, session) {
				continue
			}
			seen[session.ID] = struct{}{}
			combined.Sessions = append(combined.Sessions, session)
		}
		combined.Errors = append(combined.Errors, found.Errors...)
	}
	if len(combined.Sessions) == 0 && len(combined.Errors) > 0 && len(harnesses) == 1 {
		return combined, fmt.Errorf("%s", combined.Errors[0])
	}
	return combined, nil
}

// StatusFor inspects the locally selected target for a checkout.
func StatusFor(ctx context.Context, stateDir, project string) (Status, error) {
	return statusWith(ctx, defaultHarnesses(), stateDir, project)
}

func statusWith(ctx context.Context, harnesses []Harness, stateDir, project string) (Status, error) {
	canonical, dir, err := resolvePaths(ctx, stateDir, project)
	if err != nil {
		return Status{}, err
	}
	target, err := loadTarget(ctx, dir, canonical)
	if err != nil {
		return Status{}, err
	}
	if target == nil {
		return Status{State: "detached"}, nil
	}
	h, err := selectHarness(harnesses, target.Harness)
	if err != nil {
		return Status{Agent: target, State: stateOffline, Error: err.Error()}, nil
	}
	return h.Inspect(ctx, *target, dir)
}

// Select verifies a live session in this checkout and saves it locally.
func Select(ctx context.Context, stateDir, project, id string) (Target, error) {
	return selectWith(ctx, defaultHarnesses(), stateDir, project, id)
}

func selectWith(ctx context.Context, harnesses []Harness, stateDir, project, id string) (Target, error) {
	canonical, dir, err := resolvePaths(ctx, stateDir, project)
	if err != nil {
		return Target{}, err
	}
	found, err := discoverWith(ctx, harnesses, dir, canonical)
	if err != nil {
		return Target{}, err
	}
	for _, choice := range found.Sessions {
		if choice.ID != id {
			continue
		}
		if err := saveTarget(ctx, dir, canonical, choice); err != nil {
			return Target{}, err
		}
		return choice, nil
	}
	return Target{}, fmt.Errorf("session %q is not available in this checkout", id)
}

// Detach removes the locally selected target for a checkout. If expectedID is
// non-empty, detachment fails if another target is currently stored.
func Detach(ctx context.Context, stateDir, project, expectedID string) error {
	canonical, dir, err := resolvePaths(ctx, stateDir, project)
	if err != nil {
		return err
	}
	return clearTarget(ctx, dir, canonical, expectedID)
}

// Focus brings the locally selected target's UI or terminal pane to focus.
func Focus(ctx context.Context, stateDir, project string) (Target, error) {
	return focusWith(ctx, defaultHarnesses(), stateDir, project)
}

func focusWith(ctx context.Context, harnesses []Harness, stateDir, project string) (Target, error) {
	canonical, dir, err := resolvePaths(ctx, stateDir, project)
	if err != nil {
		return Target{}, err
	}
	target, err := loadTarget(ctx, dir, canonical)
	if err != nil {
		return Target{}, err
	}
	if target == nil {
		return Target{}, fmt.Errorf("no agent selected for this checkout")
	}
	h, err := selectHarness(harnesses, target.Harness)
	if err != nil {
		return Target{}, err
	}
	if err := h.Focus(ctx, *target); err != nil {
		return Target{}, err
	}
	return *target, nil
}

// Deliver submits a local notification payload to the checkout's selected
// target through its harness adapter.
func Deliver(ctx context.Context, stateDir, project string, req DeliveryRequest) (DeliveryResult, error) {
	return deliverWith(ctx, defaultHarnesses(), stateDir, project, req)
}

func deliverWith(ctx context.Context, harnesses []Harness, stateDir, project string, req DeliveryRequest) (DeliveryResult, error) {
	if err := validateDeliveryRequest(req); err != nil {
		return DeliveryResult{}, err
	}
	canonical, dir, err := resolvePaths(ctx, stateDir, project)
	if err != nil {
		return DeliveryResult{}, err
	}
	target, err := loadTarget(ctx, dir, canonical)
	if err != nil {
		return DeliveryResult{}, err
	}
	if target == nil {
		return DeliveryResult{}, fmt.Errorf("no agent selected for this checkout")
	}
	if req.ExpectedTarget != "" && target.ID != req.ExpectedTarget {
		return DeliveryResult{}, fmt.Errorf("selected target changed (%s != %s); refresh status before delivering", target.ID, req.ExpectedTarget)
	}
	h, err := selectHarness(harnesses, target.Harness)
	if err != nil {
		return DeliveryResult{}, err
	}
	req.Directory = dir
	return h.Deliver(ctx, *target, req)
}

func resolvePaths(ctx context.Context, stateDir, project string) (string, string, error) {
	canonical, err := inbox.Project(ctx, project)
	if err != nil {
		return "", "", err
	}
	dir, err := inbox.StateDir(stateDir)
	if err != nil {
		return "", "", err
	}
	return canonical, dir, nil
}
