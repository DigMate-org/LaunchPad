package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	defaultLogMaxBytes = 10 * 1024 * 1024 // 10 MiB per log file, keeping one .1 backup
	maxLogTailRead     = 256 * 1024       // 256 KiB tail window
)

// RotatingLogFile appends timestamped logs to a private (0600 / user-DACL) log file
// and rotates once size exceeds maxBytes so long-running background relays never fill disk.
type RotatingLogFile struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
	closed   bool
}

func OpenRotatingLogFile(path string, maxBytes int64) (*RotatingLogFile, error) {
	if maxBytes <= 0 {
		maxBytes = defaultLogMaxBytes
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create log directory: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open log file %s: %w", path, err)
	}
	if err := restrictStateFile(path); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("protect log file %s: %w", path, err)
	}
	var size int64
	if st, err := f.Stat(); err == nil {
		size = st.Size()
	}
	return &RotatingLogFile{
		path:     path,
		maxBytes: maxBytes,
		file:     f,
		size:     size,
	}, nil
}

func (r *RotatingLogFile) reopenAppendLocked() error {
	if err := os.MkdirAll(filepath.Dir(r.path), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(r.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	_ = restrictStateFile(r.path)
	var size int64
	if st, err := f.Stat(); err == nil {
		size = st.Size()
	}
	r.file = f
	r.size = size
	return nil
}

func (r *RotatingLogFile) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return 0, os.ErrClosed
	}
	if r.file == nil {
		if err := r.reopenAppendLocked(); err != nil {
			return 0, fmt.Errorf("reopen log file %s: %w", r.path, err)
		}
	}
	if r.size+int64(len(p)) > r.maxBytes && r.size > 0 {
		if err := r.rotateLocked(); err != nil && r.file == nil {
			return 0, fmt.Errorf("rotate log file %s: %w", r.path, err)
		}
	}
	n, err := r.file.Write(p)
	r.size += int64(n)
	return n, err
}

func (r *RotatingLogFile) rotateLocked() error {
	if runtime.GOOS == "windows" {
		return r.rotateWithPreCloseLocked()
	}
	_ = r.file.Sync()
	oldFile := r.file
	backup := r.path + ".1"

	renameErr := os.Rename(r.path, backup)
	if renameErr != nil && !errors.Is(renameErr, os.ErrNotExist) {
		// Keep oldFile open so logging continues on the existing handle.
		return renameErr
	}
	if errors.Is(renameErr, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(r.path), 0o700); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(r.path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		if renameErr == nil {
			_ = os.Rename(backup, r.path)
		}
		return err
	}
	_ = restrictStateFile(r.path)
	r.file = f
	r.size = 0
	_ = oldFile.Close()
	return nil
}

// rotateWithPreCloseLocked closes r.file before renaming (required on Windows where open files
// cannot be renamed) and restores an append handle if rotation or reopening fails.
func (r *RotatingLogFile) rotateWithPreCloseLocked() error {
	if r.file != nil {
		_ = r.file.Sync()
		_ = r.file.Close()
		r.file = nil
	}
	backup := r.path + ".1"
	_ = os.Remove(backup)
	renameErr := os.Rename(r.path, backup)
	if renameErr != nil && !errors.Is(renameErr, os.ErrNotExist) {
		_ = r.reopenAppendLocked()
		return renameErr
	}
	if errors.Is(renameErr, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(r.path), 0o700); err != nil {
			_ = r.reopenAppendLocked()
			return err
		}
	}
	f, err := os.OpenFile(r.path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		if renameErr == nil {
			_ = os.Rename(backup, r.path)
		}
		_ = r.reopenAppendLocked()
		return err
	}
	_ = restrictStateFile(r.path)
	r.file = f
	r.size = 0
	return nil
}

func (r *RotatingLogFile) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	return err
}

// ReadLogTail returns the last N lines of path (reading at most 256 KiB from EOF).
func ReadLogTail(path string, lines int) (string, error) {
	if lines <= 0 {
		lines = 50
	}
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	size := st.Size()
	if size == 0 {
		return "", nil
	}
	start := int64(0)
	if size > maxLogTailRead {
		start = size - maxLogTailRead
	}
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return "", err
	}
	data, err := io.ReadAll(io.LimitReader(f, maxLogTailRead))
	if err != nil {
		return "", err
	}
	if start > 0 {
		if idx := bytes.IndexByte(data, '\n'); idx >= 0 && idx+1 < len(data) {
			data = data[idx+1:]
		}
	}
	text := strings.TrimRight(string(data), "\r\n")
	if text == "" {
		return "", nil
	}
	all := strings.Split(text, "\n")
	if len(all) > lines {
		all = all[len(all)-lines:]
	}
	return strings.Join(all, "\n") + "\n", nil
}
