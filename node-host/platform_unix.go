//go:build linux || darwin

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func validateStateDir(path string, create bool) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
		return perr("UNSAFE_STATE_DIR", "State directory must be a clean absolute path")
	}
	if create {
		if err := os.MkdirAll(path, 0700); err != nil {
			return err
		}
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm() != 0700 || !ok || int(stat.Uid) != os.Getuid() {
		return perr("UNSAFE_STATE_DIR", "State directory must be owned by this user with mode 0700")
	}
	// Reject symlink ancestors as well; a private final directory is insufficient
	// when another path component can redirect the service between invocations.
	for parent := filepath.Dir(path); parent != "/"; parent = filepath.Dir(parent) {
		info, err := os.Lstat(parent)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return perr("UNSAFE_STATE_DIR", "State directory cannot have symlink ancestors")
		}
	}
	return nil
}

func acquireLock(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	if err = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, perr("HOST_ALREADY_RUNNING", "Another Node Host owns this state directory")
	}
	return f, nil
}

func configureChild(cmd *exec.Cmd) {
	// A separate process group gives cleanup a precise scope. Never signal a
	// process by executable name, user ID, discovered session ID or parent PID.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func signalChild(cmd *exec.Cmd, signal syscall.Signal) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, signal)
	}
}

// Persist the gate across a service restart so health validation and rollback
// cannot race a newly submitted prompt. The deployment lock owner clears it.
func (h *host) setDrainFlag(enabled bool) error {
	if h.stateDir == "" {
		return nil
	}
	path := filepath.Join(h.stateDir, "update-draining")
	if enabled {
		fd, err := syscall.Open(path, syscall.O_CREAT|syscall.O_WRONLY|syscall.O_NOFOLLOW, 0600)
		if err != nil {
			return perr("DRAIN_STATE_FAILED", "Cannot persist the update gate")
		}
		file := os.NewFile(uintptr(fd), path)
		if err = file.Sync(); err != nil {
			file.Close()
			return perr("DRAIN_STATE_FAILED", "Cannot persist the update gate")
		}
		if err = file.Close(); err != nil {
			return err
		}
	} else if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return perr("DRAIN_STATE_FAILED", "Cannot clear the update gate")
	}
	// Sync the directory entry as well as the file; a power failure should not
	// silently remove a gate acknowledged to the installer.
	dir, err := os.Open(h.stateDir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
