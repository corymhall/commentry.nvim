package inbox

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"syscall"
)

// WithFileLock acquires an exclusive advisory lock on lockPath for the
// duration of fn so concurrent local read-modify-write cycles do not clobber
// unrelated entries.
func WithFileLock(lockPath string, fn func() error) error {
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return err
	}
	// #nosec G304 G703 -- lockPath is derived from the state directory and a fixed lock filename.
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		_ = lockFile.Close()
	}()

	rawFD := lockFile.Fd()
	if rawFD > uintptr(math.MaxInt) {
		return fmt.Errorf("lock file descriptor out of range: %d", rawFD)
	}
	fd := int(rawFD)
	for {
		err = syscall.Flock(fd, syscall.LOCK_EX)
		if !errors.Is(err, syscall.EINTR) {
			break
		}
	}
	if err != nil {
		return fmt.Errorf("locking %s: %w", lockPath, err)
	}
	defer func() {
		_ = syscall.Flock(fd, syscall.LOCK_UN)
	}()

	return fn()
}
