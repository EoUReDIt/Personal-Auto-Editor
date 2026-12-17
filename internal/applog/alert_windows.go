//go:build windows

package applog

import (
	"syscall"
	"unsafe"
)

// Alert shows a plain Windows message box. The built app has no console, so
// this is how a start-up failure reaches the person at the screen.
func Alert(title, message string) {
	user32 := syscall.NewLazyDLL("user32.dll")
	box := user32.NewProc("MessageBoxW")
	t, err1 := syscall.UTF16PtrFromString(title)
	m, err2 := syscall.UTF16PtrFromString(message)
	if err1 != nil || err2 != nil || box.Find() != nil {
		return
	}
	const mbOK, mbIconError = 0x0, 0x10
	_, _, _ = box.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), mbOK|mbIconError)
}
