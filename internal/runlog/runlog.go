// Package runlog keeps run-log.json, the app's JSON record of every analysis
// run, as src/server/runLogger.ts did. The file format is unchanged, so logs
// written by the old Node server keep working.
package runlog

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/jsx"
)

const maxEntries = 500

var sensitiveKey = regexp.MustCompile(`(?i)(api[_-]?key|authorization|secret|password|bearer|credential)`)

// Entry is one logged event.
type Entry struct {
	ID           string         `json:"id"`
	Timestamp    string         `json:"timestamp"`
	Source       string         `json:"source"`
	Category     string         `json:"category"`
	Level        string         `json:"level"`
	Mode         *string        `json:"mode,omitempty"`
	DryRun       *bool          `json:"dry_run,omitempty"`
	ProviderMode *string        `json:"provider_mode,omitempty"`
	Summary      string         `json:"summary"`
	Details      map[string]any `json:"details,omitempty"`
}

// Environment says what the log was written on. node_version keeps its old
// name so older logs and the screens read the same shape; it now holds Go's version.
type Environment struct {
	Platform    string `json:"platform"`
	Arch        string `json:"arch"`
	NodeVersion string `json:"node_version"`
	Cwd         string `json:"cwd"`
}

// Summary totals the runs in the log.
type Summary struct {
	TotalEvents    int     `json:"total_events"`
	CompletedRuns  int     `json:"completed_runs"`
	BlockedRuns    int     `json:"blocked_runs"`
	ErrorCount     int     `json:"error_count"`
	LastMode       *string `json:"last_mode"`
	LastProvider   *string `json:"last_provider"`
	TotalTokensIn  float64 `json:"total_tokens_in"`
	TotalTokensOut float64 `json:"total_tokens_out"`
}

// Document is the whole run-log.json file.
type Document struct {
	App           string      `json:"app"`
	SchemaVersion string      `json:"schema_version"`
	LogFile       string      `json:"log_file"`
	CreatedAt     string      `json:"created_at"`
	UpdatedAt     string      `json:"updated_at"`
	Environment   Environment `json:"environment"`
	Summary       Summary     `json:"summary"`
	Entries       []Entry     `json:"entries"`
}

// Input is one event to add.
type Input struct {
	Source       string
	Category     string
	Level        string
	Mode         string
	DryRun       *bool
	ProviderMode string
	Summary      string
	Details      map[string]any
	TokensIn     float64
	TokensOut    float64
	RunOutcome   string // "completed", "blocked", "error" or ""
}

// Logger writes one run-log.json, one change at a time.
type Logger struct {
	mu   sync.Mutex
	path string
	now  func() time.Time
}

// New returns a logger for run-log.json inside dir.
func New(dir string) *Logger {
	return &Logger{path: filepath.Join(dir, "run-log.json"), now: time.Now}
}

// Path is the full path of run-log.json.
func (l *Logger) Path() string { return l.path }

func isoNow(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// platform and arch use Node's names (win32, x64) so old and new logs match.
func environment() Environment {
	platform := runtime.GOOS
	if platform == "windows" {
		platform = "win32"
	}
	arch := runtime.GOARCH
	switch arch {
	case "amd64":
		arch = "x64"
	case "386":
		arch = "ia32"
	}
	cwd, _ := os.Getwd()
	return Environment{platform, arch, runtime.Version(), cwd}
}

func (l *Logger) empty() Document {
	now := isoNow(l.now())
	return Document{
		App: "Personal Auto Editor", SchemaVersion: "1.0", LogFile: l.path,
		CreatedAt: now, UpdatedAt: now, Environment: environment(), Entries: []Entry{},
	}
}

func (l *Logger) readExisting() Document {
	raw, err := os.ReadFile(l.path)
	if err != nil {
		return l.empty()
	}
	var parsed struct {
		CreatedAt any              `json:"created_at"`
		UpdatedAt any              `json:"updated_at"`
		Summary   *json.RawMessage `json:"summary"`
		Entries   json.RawMessage  `json:"entries"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		// Keep the broken file as a backup and start a fresh log.
		_ = copyFile(l.path, fmt.Sprintf("%s.corrupt.%d.bak", l.path, l.now().UnixMilli()))
		return l.empty()
	}
	doc := l.empty()
	if s, ok := parsed.CreatedAt.(string); ok {
		doc.CreatedAt = s
	}
	if s, ok := parsed.UpdatedAt.(string); ok {
		doc.UpdatedAt = s
	}
	if parsed.Summary != nil {
		_ = json.Unmarshal(*parsed.Summary, &doc.Summary)
	}
	var entries []Entry
	if json.Unmarshal(parsed.Entries, &entries) == nil && entries != nil {
		doc.Entries = entries
	}
	return doc
}

func copyFile(from, to string) error {
	data, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	return os.WriteFile(to, data, 0o644)
}

func (l *Logger) write(doc Document) error {
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := l.path + ".tmp." + strconv.Itoa(os.Getpid())
	if err := os.WriteFile(tmp, data, 0o644); err == nil {
		if err := os.Rename(tmp, l.path); err == nil {
			return nil
		}
	}
	// Windows can refuse the rename while another program has the file open.
	_ = os.Remove(tmp)
	return os.WriteFile(l.path, data, 0o644)
}

func sanitize(v any, depth int) any {
	if depth > 5 || v == nil {
		return v
	}
	switch t := v.(type) {
	case string:
		if jsx.Len(t) > 2000 {
			return jsx.Slice(t, 2000) + "... [truncated]"
		}
		return t
	case float64, int, int64, int32, bool:
		return t
	case []any:
		if len(t) > 50 {
			t = t[:50]
		}
		out := make([]any, len(t))
		for i, item := range t {
			out[i] = sanitize(item, depth+1)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			if sensitiveKey.MatchString(k) {
				out[k] = "[REDACTED]"
			} else {
				out[k] = sanitize(val, depth+1)
			}
		}
		return out
	default:
		// Round-trip anything else through JSON so it is stored as plain data.
		data, err := json.Marshal(t)
		if err != nil {
			return fmt.Sprint(t)
		}
		var plain any
		_ = json.Unmarshal(data, &plain)
		return sanitize(plain, depth)
	}
}

func optString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

const idChars = "0123456789abcdefghijklmnopqrstuvwxyz"

// Append adds one event and returns the updated log.
func (l *Logger) Append(in Input) (Document, error) {
	l.mu.Lock()
	defer l.mu.Unlock()

	doc := l.readExisting()
	now := l.now()
	stamp := isoNow(now)

	suffix := make([]byte, 5)
	for i := range suffix {
		suffix[i] = idChars[rand.IntN(len(idChars))]
	}
	entry := Entry{
		ID:           "log_" + strconv.FormatInt(now.UnixMilli(), 36) + "_" + string(suffix),
		Timestamp:    stamp,
		Source:       in.Source,
		Category:     in.Category,
		Level:        in.Level,
		Mode:         optString(in.Mode),
		DryRun:       in.DryRun,
		ProviderMode: optString(in.ProviderMode),
		Summary:      in.Summary,
	}
	if in.Details != nil {
		entry.Details, _ = sanitize(in.Details, 0).(map[string]any)
	}

	doc.UpdatedAt = stamp
	doc.LogFile = l.path
	doc.Environment = environment()
	doc.Summary.TotalEvents++
	if in.RunOutcome == "completed" {
		doc.Summary.CompletedRuns++
	}
	if in.RunOutcome == "blocked" {
		doc.Summary.BlockedRuns++
	}
	if in.Level == "error" || in.RunOutcome == "error" {
		doc.Summary.ErrorCount++
	}
	if in.Mode != "" {
		doc.Summary.LastMode = optString(in.Mode)
	}
	if in.ProviderMode != "" {
		doc.Summary.LastProvider = optString(in.ProviderMode)
	}
	if in.TokensIn > 0 {
		doc.Summary.TotalTokensIn += in.TokensIn
	}
	if in.TokensOut > 0 {
		doc.Summary.TotalTokensOut += in.TokensOut
	}
	doc.Entries = append(doc.Entries, entry)
	if len(doc.Entries) > maxEntries {
		doc.Entries = doc.Entries[len(doc.Entries)-maxEntries:]
	}
	return doc, l.write(doc)
}

// Read returns the log, creating the file if it is missing.
func (l *Logger) Read() (Document, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	doc := l.readExisting()
	if _, err := os.Stat(l.path); os.IsNotExist(err) {
		if err := l.write(doc); err != nil {
			return doc, err
		}
	}
	return doc, nil
}

// Reset replaces the log with an empty one.
func (l *Logger) Reset() (Document, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	doc := l.empty()
	return doc, l.write(doc)
}
