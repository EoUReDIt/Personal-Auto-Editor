//go:build !windows

package applog

import "os"

// Alert prints the message on other systems, where a console is available.
func Alert(title, message string) {
	_, _ = os.Stderr.WriteString(title + ": " + message + "\n")
}
