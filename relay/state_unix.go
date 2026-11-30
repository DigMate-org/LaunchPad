//go:build !windows

package main

import "os"

func restrictStateFile(path string) error {
	return os.Chmod(path, 0o600)
}
