// Package applog writes the desktop app's own log file, pae-app.log, next to
// the .exe. The built app has no console window, so without this file a
// failure at start-up would leave no trace at all.
package applog

import (
	"fmt"
	"io"
	"log"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

// FileName is the log file's name inside the data folder.
const FileName = "pae-app.log"

// maxSize: when the log grows past this, it is moved to pae-app.old.log and a
// new one is started, so it never grows without end.
const maxSize = 2 << 20

// Log is the open log file. It is safe to use from several goroutines.
type Log struct {
	mu   sync.Mutex
	file *os.File
	Path string
}

// Open opens (or creates) the log in dir and points the standard logger at it
// as well as at stderr. If the file can't be opened, logging goes to stderr
// only and the error is returned.
func Open(dir string) (*Log, error) {
	path := filepath.Join(dir, FileName)
	if info, err := os.Stat(path); err == nil && info.Size() > maxSize {
		_ = os.Rename(path, filepath.Join(dir, "pae-app.old.log"))
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return &Log{Path: path}, err
	}
	l := &Log{file: f, Path: path}
	log.SetOutput(io.MultiWriter(os.Stderr, l))
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	return l, nil
}

// Write appends raw bytes to the file (it makes Log an io.Writer).
func (l *Log) Write(p []byte) (int, error) {
	if l == nil || l.file == nil {
		return len(p), nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.file.Write(p)
}

// Printf writes one time-stamped line.
func (l *Log) Printf(format string, args ...any) {
	line := time.Now().Format("2006-01-02 15:04:05.000") + " " + fmt.Sprintf(format, args...)
	if len(line) == 0 || line[len(line)-1] != '\n' {
		line += "\n"
	}
	_, _ = l.Write([]byte(line))
	_, _ = os.Stderr.WriteString(line)
}

// Slog returns a structured logger that writes to the same file, for Wails'
// own messages.
func (l *Log) Slog(level slog.Level) *slog.Logger {
	return slog.New(slog.NewTextHandler(io.MultiWriter(os.Stderr, l), &slog.HandlerOptions{Level: level}))
}

// StartBanner records what is needed to tell one run from another.
func (l *Log) StartBanner(version, dataDir string) {
	exe, _ := os.Executable()
	wd, _ := os.Getwd()
	l.Printf("==== Personal Auto Editor (Go) starting ====")
	l.Printf("version=%s go=%s os=%s arch=%s", version, runtime.Version(), runtime.GOOS, runtime.GOARCH)
	l.Printf("exe=%s", exe)
	l.Printf("working_dir=%s data_dir=%s", wd, dataDir)
}

// Close flushes and closes the file.
func (l *Log) Close() {
	if l == nil || l.file == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	_ = l.file.Sync()
	_ = l.file.Close()
	l.file = nil
}
