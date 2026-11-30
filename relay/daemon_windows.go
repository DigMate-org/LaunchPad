//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	winCreateNewProcessGroup        = 0x00000200
	winDetachedProcess              = 0x00000008
	winCreateNoWindow               = 0x08000000
	winProcessQueryLimitedInfo      = 0x1000
	winProcessTerminate             = 0x0001
	winSynchronize                  = 0x00100000
	winStillActive             uint32 = 259
)

var (
	procOpenProcess                = kernel32DLL.NewProc("OpenProcess")
	procGetExitCodeProcess         = kernel32DLL.NewProc("GetExitCodeProcess")
	procQueryFullProcessImageNameW = kernel32DLL.NewProc("QueryFullProcessImageNameW")
	procTerminateProcess           = kernel32DLL.NewProc("TerminateProcess")
	procWaitForSingleObj           = kernel32DLL.NewProc("WaitForSingleObject")
	procCloseHandle                = kernel32DLL.NewProc("CloseHandle")
)

func daemonSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		CreationFlags: winCreateNewProcessGroup | winDetachedProcess | winCreateNoWindow,
		HideWindow:    true,
	}
}

func ignoreSighup() {}

func windowsProcessMatchesExec(handle uintptr, expectedExec string) bool {
	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	r1, _, _ := procQueryFullProcessImageNameW.Call(
		handle,
		0,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
	)
	if r1 == 0 || size == 0 {
		return false
	}
	imagePath := syscall.UTF16ToString(buf[:size])
	base := strings.ToLower(filepath.Base(imagePath))
	if expectedExec != "" && strings.EqualFold(base, filepath.Base(expectedExec)) {
		return true
	}
	return strings.Contains(base, "bot-ssh-relay") || strings.Contains(base, "relay.test")
}

func isProcessAlive(pid int, expectedExec string) bool {
	if pid <= 0 {
		return false
	}
	h, _, _ := procOpenProcess.Call(uintptr(winProcessQueryLimitedInfo), 0, uintptr(uint32(pid)))
	if h == 0 {
		return false
	}
	defer procCloseHandle.Call(h)
	var code uint32
	r1, _, _ := procGetExitCodeProcess.Call(h, uintptr(unsafe.Pointer(&code)))
	if r1 == 0 || code != winStillActive {
		return false
	}
	return windowsProcessMatchesExec(h, expectedExec)
}

func stopProcess(pid int, expectedExec string, timeout time.Duration) error {
	if pid <= 0 || !isProcessAlive(pid, expectedExec) {
		return nil
	}
	if pid == os.Getpid() {
		return errors.New("refusing to terminate self")
	}
	h, _, err := procOpenProcess.Call(uintptr(winProcessTerminate|winSynchronize), 0, uintptr(uint32(pid)))
	if h == 0 {
		if !isProcessAlive(pid, expectedExec) {
			return nil
		}
		return err
	}
	defer procCloseHandle.Call(h)
	r1, _, termErr := procTerminateProcess.Call(h, 0)
	if r1 == 0 {
		if !isProcessAlive(pid, expectedExec) {
			return nil
		}
		return termErr
	}
	ms := uint32(timeout.Milliseconds())
	if ms == 0 {
		ms = 5000
	}
	_, _, _ = procWaitForSingleObj.Call(h, uintptr(ms))
	return nil
}
