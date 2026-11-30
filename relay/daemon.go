package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// PIDRecord tracks a background bot-ssh-relay daemon process for stop/restart/status commands.
type PIDRecord struct {
	PID       int    `json:"pid"`
	NodeID    string `json:"node_id,omitempty"`
	StatePath string `json:"state_path"`
	LogPath   string `json:"log_path,omitempty"`
	ExecName  string `json:"exec_name,omitempty"`
	StartedAt string `json:"started_at"`
}

func ReadPIDFile(path string) (*PIDRecord, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return nil, nil
	}
	if strings.HasPrefix(trimmed, "{") {
		var rec PIDRecord
		if err := json.Unmarshal([]byte(trimmed), &rec); err != nil {
			return nil, fmt.Errorf("invalid pid file %s: %w", path, err)
		}
		return &rec, nil
	}
	pid, err := strconv.Atoi(trimmed)
	if err != nil || pid <= 0 {
		return nil, fmt.Errorf("invalid pid file %s", path)
	}
	return &PIDRecord{PID: pid}, nil
}

func WritePIDFile(path string, rec *PIDRecord) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, ".pid-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = restrictStateFile(tmpPath)
	if err := os.Rename(tmpPath, path); err != nil {
		if runtime.GOOS == "windows" {
			_ = os.Remove(path)
			if err2 := os.Rename(tmpPath, path); err2 != nil {
				return err2
			}
		} else {
			return err
		}
	}
	cleanup = false
	_ = restrictStateFile(path)
	return nil
}

func RemovePIDFileIfOwned(path string, pid int) {
	if path == "" || pid <= 0 {
		return
	}
	rec, err := ReadPIDFile(path)
	if err != nil || rec == nil {
		return
	}
	if rec.PID == pid {
		_ = os.Remove(path)
	}
}

func StopDaemon(pidPath string, timeout time.Duration) (stopped bool, pid int, err error) {
	rec, err := ReadPIDFile(pidPath)
	if err != nil {
		_ = os.Remove(pidPath)
		return false, 0, err
	}
	if rec == nil || rec.PID <= 0 {
		return false, 0, nil
	}
	if !isProcessAlive(rec.PID, rec.ExecName) {
		_ = os.Remove(pidPath)
		return false, rec.PID, nil
	}
	if err := stopProcess(rec.PID, rec.ExecName, timeout); err != nil {
		return false, rec.PID, err
	}
	RemovePIDFileIfOwned(pidPath, rec.PID)
	return true, rec.PID, nil
}

func CheckDaemonStatus(pidPath string) (running bool, rec *PIDRecord, err error) {
	rec, err = ReadPIDFile(pidPath)
	if err != nil || rec == nil {
		return false, nil, err
	}
	if rec.PID <= 0 || !isProcessAlive(rec.PID, rec.ExecName) {
		return false, rec, nil
	}
	return true, rec, nil
}

// SpawnDaemon starts a detached background `bot-ssh-relay run --daemon-child` process
// whose stdout/stderr append to logPath, verifies it stays alive briefly, and writes pidPath.
func SpawnDaemon(exePath, centerURL, statePath, pidPath, logPath, nodeID string) (*PIDRecord, error) {
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return nil, fmt.Errorf("create log directory: %w", err)
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open log file %s: %w", logPath, err)
	}
	if err := restrictStateFile(logPath); err != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("protect log file %s: %w", logPath, err)
	}

	args := []string{
		"run",
		"--daemon-child",
		"--state", statePath,
		"--pid-file", pidPath,
		"--log-file", logPath,
	}
	if strings.TrimSpace(centerURL) != "" {
		args = append(args, "--center", strings.TrimSpace(centerURL))
	}
	cmd := exec.Command(exePath, args...)
	cmd.Stdin = nil
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = daemonSysProcAttr()

	// Strip one-time pairing token and relay-overriding env vars from the child environment so the
	// detached daemon strictly uses the resolved --center/--state/--log-file and persisted state.json.
	cleanEnv := make([]string, 0, len(os.Environ()))
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "BOT_NODE_PAIRING_TOKEN=") ||
			strings.HasPrefix(entry, "BOT_CENTER_URL=") ||
			strings.HasPrefix(entry, "BOT_RELAY_") {
			continue
		}
		cleanEnv = append(cleanEnv, entry)
	}
	cmd.Env = cleanEnv

	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("start background process: %w", err)
	}
	_ = logFile.Close()

	rec := &PIDRecord{
		PID:       cmd.Process.Pid,
		NodeID:    nodeID,
		StatePath: statePath,
		LogPath:   logPath,
		ExecName:  filepath.Base(exePath),
		StartedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := WritePIDFile(pidPath, rec); err != nil {
		_ = stopProcess(cmd.Process.Pid, rec.ExecName, 2*time.Second)
		return nil, fmt.Errorf("write pid file: %w", err)
	}

	// Wait briefly to catch immediate startup failures (invalid state, revoked node, etc.).
	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	select {
	case waitErr := <-waitDone:
		RemovePIDFileIfOwned(pidPath, rec.PID)
		tail, _ := ReadLogTail(logPath, 10)
		if tail != "" {
			return nil, fmt.Errorf("background relay exited immediately (%v):\n%s", waitErr, strings.TrimSpace(tail))
		}
		return nil, fmt.Errorf("background relay exited immediately (%v)", waitErr)
	case <-time.After(350 * time.Millisecond):
		// Process survived startup check; leave it detached in the background.
		return rec, nil
	}
}
