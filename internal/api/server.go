// Package api answers the screens' /api/* requests, as server.ts did. Inside
// the desktop app these requests never leave the program: Wails hands them to
// this handler directly, so no network port is opened.
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"google.golang.org/genai"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/limits"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/runlog"
)

const maxBodyBytes = 16 << 20 // same 16 MB limit as express.json

// GenerateFunc calls a Gemini model. Tests replace it with a stub.
type GenerateFunc func(ctx context.Context, apiKey, model string, contents []*genai.Content, cfg *genai.GenerateContentConfig) (*genai.GenerateContentResponse, error)

// Server holds what the routes share.
type Server struct {
	Log        *runlog.Logger
	Generate   GenerateFunc
	HTTPClient *http.Client
	Getenv     func(string) string
	Now        func() time.Time
	// RetryDelay is the first wait before retrying a busy model (doubles each time).
	RetryDelay time.Duration
}

// New returns a Server that logs to log and calls the real Gemini API.
func New(log *runlog.Logger) *Server {
	return &Server{
		Log:        log,
		Generate:   callGemini,
		HTTPClient: &http.Client{},
		Getenv:     os.Getenv,
		Now:        time.Now,
		RetryDelay: 600 * time.Millisecond,
	}
}

func callGemini(ctx context.Context, apiKey, model string, contents []*genai.Content, cfg *genai.GenerateContentConfig) (*genai.GenerateContentResponse, error) {
	client, err := genai.NewClient(ctx, &genai.ClientConfig{
		APIKey:  apiKey,
		Backend: genai.BackendGeminiAPI,
		HTTPOptions: genai.HTTPOptions{
			Headers: http.Header{"User-Agent": []string{"aistudio-build"}},
		},
	})
	if err != nil {
		return nil, err
	}
	return client.Models.GenerateContent(ctx, model, contents, cfg)
}

// Handler routes /api/* to the matching function and passes everything else to next.
func (s *Server) Handler(next http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/system/capabilities", s.capabilities)
	mux.HandleFunc("POST /api/ai/test-connection", s.testConnection)
	mux.HandleFunc("GET /api/logs", s.readLogs)
	mux.HandleFunc("POST /api/logs/record", s.recordLog)
	mux.HandleFunc("DELETE /api/logs", s.resetLogs)
	mux.HandleFunc("POST /api/transcribe-dialogue", s.transcribeDialogue)
	mux.HandleFunc("POST /api/analyze-candidates", s.analyzeCandidates)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			mux.ServeHTTP(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// geminiKey returns the key from .env, or "" when it is missing or still the placeholder.
func (s *Server) geminiKey() string {
	key := s.Getenv("GEMINI_API_KEY")
	if key == "MY_GEMINI_API_KEY" {
		return ""
	}
	return key
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// body is a request's JSON object, kept both as values and as raw bytes so
// fields the old server passed straight to the AI keep their exact content.
type body struct {
	values map[string]any
	raw    map[string]json.RawMessage
}

func readBody(w http.ResponseWriter, r *http.Request) (body, bool) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "Request body is larger than 16 MB."})
		} else {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Could not read the request body."})
		}
		return body{}, false
	}
	b := body{values: map[string]any{}, raw: map[string]json.RawMessage{}}
	if len(strings.TrimSpace(string(data))) == 0 {
		return b, true
	}
	// Like express.json, anything other than a JSON object or array is refused.
	if err := json.Unmarshal(data, &b.values); err != nil {
		var list []any
		if json.Unmarshal(data, &list) == nil {
			return b, true
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Request body is not valid JSON."})
		return body{}, false
	}
	_ = json.Unmarshal(data, &b.raw)
	return b, true
}

func (b body) str(key string) (string, bool) {
	s, ok := b.values[key].(string)
	return s, ok
}

func (b body) object(key string) map[string]any {
	m, _ := b.values[key].(map[string]any)
	return m
}

// rawOr returns the field's own JSON, or fallback when it is missing or null.
func (b body) rawOr(key string, fallback any) json.RawMessage {
	if raw, ok := b.raw[key]; ok && b.values[key] != nil {
		return compact(raw)
	}
	data, _ := json.Marshal(fallback)
	return data
}

// rawList returns the field's items when it is an array, else an empty list.
func (b body) rawList(key string) []json.RawMessage {
	var items []json.RawMessage
	if raw, ok := b.raw[key]; ok {
		if json.Unmarshal(raw, &items) == nil && items != nil {
			for i := range items {
				items[i] = compact(items[i])
			}
			return items
		}
	}
	return []json.RawMessage{}
}

func compact(raw json.RawMessage) json.RawMessage {
	var out bytes.Buffer
	if err := json.Compact(&out, raw); err != nil {
		return raw
	}
	return json.RawMessage(out.Bytes())
}

var transientError = regexp.MustCompile(`(?i)\b(429|503|502|504|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|rate limit)\b`)

func isTransient(err error) bool {
	var apiErr genai.APIError
	if errors.As(err, &apiErr) {
		switch apiErr.Code {
		case 429, 502, 503, 504:
			return true
		}
	}
	var apiErrPtr *genai.APIError
	if errors.As(err, &apiErrPtr) && apiErrPtr != nil {
		switch apiErrPtr.Code {
		case 429, 502, 503, 504:
			return true
		}
	}
	return transientError.MatchString(err.Error())
}

// withRetry retries busy-model errors twice, waiting 0.6 s then 1.2 s.
func (s *Server) withRetry(ctx context.Context, fn func() (*genai.GenerateContentResponse, error)) (*genai.GenerateContentResponse, error) {
	const maxRetries = 2
	var lastErr error
	for attempt := 0; attempt <= maxRetries; attempt++ {
		resp, err := fn()
		if err == nil {
			return resp, nil
		}
		lastErr = err
		if attempt >= maxRetries || !isTransient(err) {
			return nil, err
		}
		select {
		case <-time.After(s.RetryDelay * time.Duration(1<<attempt)):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return nil, lastErr
}

// validateSafeBaseURL allows https anywhere and plain http only on this computer.
func validateSafeBaseURL(raw string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", errors.New("Invalid URL")
	}
	host := parsed.Hostname()
	isLocal := host == "localhost" || host == "127.0.0.1" || host == "::1"
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && !(scheme == "http" && isLocal) {
		return "", errors.New("Custom Base URL must use https:// (or http:// for localhost/127.0.0.1).")
	}
	parsed.Scheme = scheme
	parsed.Host = strings.ToLower(parsed.Host)
	return strings.TrimSuffix(parsed.String(), "/"), nil
}

func errMessage(err error, fallback string) string {
	if err == nil || err.Error() == "" {
		return fallback
	}
	return err.Error()
}

func boolPtr(b bool) *bool { return &b }

func (s *Server) capabilities(w http.ResponseWriter, _ *http.Request) {
	lockFullMode := s.Getenv("CUTBENCH_LOCK_FULL_MODE") == "true"
	defaultTestMode := !lockFullMode && s.Getenv("DEFAULT_TEST_MODE") != "false"
	writeJSON(w, http.StatusOK, map[string]any{
		"runtimeMode":        "browser_streaming",
		"desktopShell":       true,
		"defaultTestMode":    defaultTestMode,
		"lockFullMode":       lockFullMode,
		"hasServerGeminiKey": s.geminiKey() != "",
		"testModeCapGb":      limits.TestModeCapGB,
		"fullModeCapGb":      limits.FullModeCapGB,
		"amdNativeDetected":  false,
		"runLogFile":         s.Log.Path(),
	})
}
