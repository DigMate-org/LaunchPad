//go:build windows

package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

const (
	winSDDLRevision1               = 1
	winSEFileObject                = 1
	winDACLSecurityInformation     = 0x00000004
	winProtectedDACLSecurityInfo   = 0x80000000
	winProtectedUserDACLFlags      = winDACLSecurityInformation | winProtectedDACLSecurityInfo
)

var (
	advapi32DLL                          = syscall.NewLazyDLL("advapi32.dll")
	procConvertStringSDToSDW             = advapi32DLL.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	procGetSecurityDescriptorDacl        = advapi32DLL.NewProc("GetSecurityDescriptorDacl")
	procSetNamedSecurityInfoW            = advapi32DLL.NewProc("SetNamedSecurityInfoW")
	kernel32DLL                          = syscall.NewLazyDLL("kernel32.dll")
	procLocalFree                        = kernel32DLL.NewProc("LocalFree")
)

// restrictStateFile applies a protected DACL on Windows granting Full Access exclusively to
// the current process user SID and Local SYSTEM, stripping all inherited permissions.
func restrictStateFile(path string) error {
	tok, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return fmt.Errorf("open process token: %w", err)
	}
	defer tok.Close()

	user, err := tok.GetTokenUser()
	if err != nil {
		return fmt.Errorf("read token user: %w", err)
	}
	userSID, err := user.User.Sid.String()
	if err != nil {
		return fmt.Errorf("format user SID: %w", err)
	}
	sddl, err := buildWindowsUserOnlySDDL(userSID)
	if err != nil {
		return err
	}

	sddlPtr, err := syscall.UTF16PtrFromString(sddl)
	if err != nil {
		return err
	}
	var sd uintptr
	r1, _, callErr := procConvertStringSDToSDW.Call(
		uintptr(unsafe.Pointer(sddlPtr)),
		uintptr(winSDDLRevision1),
		uintptr(unsafe.Pointer(&sd)),
		0,
	)
	if r1 == 0 {
		return fmt.Errorf("ConvertStringSecurityDescriptorToSecurityDescriptorW: %w", callErr)
	}
	defer procLocalFree.Call(sd)

	var daclPresent int32
	var dacl uintptr
	var daclDefaulted int32
	r1, _, callErr = procGetSecurityDescriptorDacl.Call(
		sd,
		uintptr(unsafe.Pointer(&daclPresent)),
		uintptr(unsafe.Pointer(&dacl)),
		uintptr(unsafe.Pointer(&daclDefaulted)),
	)
	if r1 == 0 || daclPresent == 0 || dacl == 0 {
		return fmt.Errorf("GetSecurityDescriptorDacl: %w", callErr)
	}

	pathPtr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	status, _, _ := procSetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		uintptr(winSEFileObject),
		uintptr(winProtectedUserDACLFlags),
		0,
		0,
		dacl,
		0,
	)
	if status != 0 {
		return fmt.Errorf("SetNamedSecurityInfoW: %w", syscall.Errno(status))
	}
	return nil
}
