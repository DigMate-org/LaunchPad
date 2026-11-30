//go:build !windows

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func daemonSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setsid: true}
}

func ignoreSighup() {
	signal.Ignore(syscall.SIGHUP)
}

func matchesRelayExecName(candidate, expectedExec string) bool {
	cand := strings.TrimSpace(candidate)
	if cand == "" {
		return false
	}
	base := filepath.Base(cand)
	if expectedExec != "" {
		expBase := filepath.Base(expectedExec)
		if base == expBase || strings.Contains(cand, expBase) {
			return true
		}
	}
	return strings.Contains(base, "bot-ssh-relay") || strings.Contains(base, "relay.test") ||
		strings.Contains(cand, "bot-ssh-relay") || strings.Contains(cand, "relay.test")
}

func unixMatchesProcess(pid int, expectedExec string) bool {
	if runtime.GOOS == "linux" {
		procDir := filepath.Join("/proc", strconv.Itoa(pid))
		if statBytes, err := os.ReadFile(filepath.Join(procDir, "stat")); err == nil {
			// Format: "<pid> (<comm>) <state> ..."
			s := string(statBytes)
			if idx := strings.LastIndexByte(s, ')'); idx >= 0 && idx+2 < len(s) {
				state := s[idx+2]
				if state == 'Z' || state == 'X' {
					return false
				}
			}
		} else if errors.Is(err, os.ErrNotExist) {
			return false
		}
		cmdlineBytes, err := os.ReadFile(filepath.Join(procDir, "cmdline"))
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
				return false
			}
			// Fallback to /proc/<pid>/comm if cmdline is temporarily unreadable.
			if commBytes, commErr := os.ReadFile(filepath.Join(procDir, "comm")); commErr == nil {
				return matchesRelayExecName(string(commBytes), expectedExec)
			}
			return false
		}
		if len(cmdlineBytes) == 0 {
			return false
		}
		cmdline := strings.ReplaceAll(string(cmdlineBytes), "\x00", " ")
		return matchesRelayExecName(cmdline, expectedExec)
	}

	// macOS / BSD: verify process state and executable name via ps so reused PIDs are never misidentified.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-p", strconv.Itoa(pid), "-o", "stat=,comm=").Output()
	if err != nil {
		return false
	}
	line := strings.TrimSpace(string(out))
	if line == "" {
		return false
	}
	fields := strings.Fields(line)
	if len(fields) < 2 {
		return false
	}
	if strings.ContainsAny(fields[0], "ZX") {
		return false
	}
	comm := strings.Join(fields[1:], " ")
	return matchesRelayExecName(comm, expectedExec)
}

func isProcessAlive(pid int, expectedExec string) bool {
	if pid <= 1 {
		return false
	}
	err := syscall.Kill(pid, 0)
	if err != nil && !errors.Is(err, syscall.EPERM) {
		return false
	}
	return unixMatchesProcess(pid, expectedExec)
}

func stopProcess(pid int, expectedExec string, timeout time.Duration) error {
	if !isProcessAlive(pid, expectedExec) {
		return nil
	}
	if pid == os.Getpid() {
		return errors.New("refusing to signal self")
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !isProcessAlive(pid, expectedExec) {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	killDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(killDeadline) {
		if !isProcessAlive(pid, expectedExec) {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return nil
}
