package applog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenWritesAndRotates(t *testing.T) {
	dir := t.TempDir()
	big := filepath.Join(dir, FileName)
	if err := os.WriteFile(big, make([]byte, maxSize+1), 0o644); err != nil {
		t.Fatal(err)
	}
	l, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	l.StartBanner("test", dir)
	l.Printf("hello %d", 42)
	l.Slog(0).Info("from slog", "k", "v")
	l.Close()

	if _, err := os.Stat(filepath.Join(dir, "pae-app.old.log")); err != nil {
		t.Fatalf("old log not kept: %v", err)
	}
	got, err := os.ReadFile(big)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"==== Personal Auto Editor (Go) starting ====", "hello 42", "from slog"} {
		if !strings.Contains(string(got), want) {
			t.Errorf("log is missing %q:\n%s", want, got)
		}
	}
}
