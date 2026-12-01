package agent

import (
	"context"
	"os"

	"github.com/corymhall/commentry.nvim/pibridge"
)

// piHarness delivers directly to Pi over its private Unix socket receiver.
// Errors never fall back to Rex terminal paste.
type piHarness struct{}

func (piHarness) Handles(harnessName string) bool {
	return harnessName == "pi" && os.Getenv("COMMENTRY_PI_TRANSPORT") != "rex"
}

func (piHarness) Discover(_ context.Context, _ string, _ bool) (Discovery, error) {
	// Pi sessions running in Rex panes are discovered in a single Rex query
	// by rexHarness with harness="pi".
	return Discovery{}, nil
}

func (piHarness) Inspect(ctx context.Context, target Target, directory string, exactCheckout bool) (Status, error) {
	state, err := rexSessionState(ctx, target, exactCheckout)
	if err != nil {
		return Status{Agent: &target, State: "offline", Transport: "pi-native", Error: err.Error()}, nil
	}
	status := Status{Agent: &target, State: state, Transport: "pi-native"}
	if session, probeErr := pibridge.Session(ctx, target.ID, target.Project, directory); probeErr == nil {
		status.Session = session
	}
	return status, nil
}

func (piHarness) Focus(ctx context.Context, target Target, exactCheckout bool) error {
	return rexFocus(ctx, target, exactCheckout)
}

func (piHarness) Deliver(ctx context.Context, target Target, req DeliveryRequest) (DeliveryResult, error) {
	if err := validateDeliveryRequest(req); err != nil {
		return DeliveryResult{}, err
	}
	if _, err := rexSessionState(ctx, target, true); err != nil {
		return DeliveryResult{}, err
	}
	// Never fall back to terminal paste after a native Pi error.
	var (
		session string
		err     error
	)
	if req.ExpectedSession != "" {
		session, err = pibridge.SendToSession(ctx, target.ID, target.Project, req.Directory, req.ExpectedSession, req.Text, req.Mode)
	} else {
		session, err = pibridge.Send(ctx, target.ID, target.Project, req.Directory, req.Text, req.Mode)
	}
	if err != nil {
		return DeliveryResult{}, err
	}
	return DeliveryResult{
		Target:    target,
		Mode:      req.Mode,
		Transport: "pi-native",
		Session:   session,
		Submitted: true,
	}, nil
}
