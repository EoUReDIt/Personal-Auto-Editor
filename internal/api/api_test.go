package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/genai"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/runlog"
)

func newTestServer(t *testing.T, env map[string]string) (*Server, http.Handler) {
	t.Helper()
	s := New(runlog.New(t.TempDir()))
	s.Getenv = func(k string) string { return env[k] }
	s.RetryDelay = time.Millisecond
	s.Generate = func(context.Context, string, string, []*genai.Content, *genai.GenerateContentConfig) (*genai.GenerateContentResponse, error) {
		t.Fatal("Gemini should not be called")
		return nil, nil
	}
	notFound := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	return s, s.Handler(notFound)
}

func call(t *testing.T, h http.Handler, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func geminiText(text string, in, out int32) *genai.GenerateContentResponse {
	return &genai.GenerateContentResponse{
		Candidates:    []*genai.Candidate{{Content: genai.NewContentFromText(text, genai.RoleModel)}},
		UsageMetadata: &genai.GenerateContentResponseUsageMetadata{PromptTokenCount: in, CandidatesTokenCount: out},
	}
}

func TestOtherPathsGoToTheScreens(t *testing.T) {
	_, h := newTestServer(t, nil)
	if code, _ := call(t, h, "GET", "/index.html", ""); code != http.StatusTeapot {
		t.Fatalf("non-API path should reach the next handler, got %d", code)
	}
}

func TestCapabilities(t *testing.T) {
	_, h := newTestServer(t, map[string]string{"GEMINI_API_KEY": "MY_GEMINI_API_KEY"})
	code, out := call(t, h, "GET", "/api/system/capabilities", "")
	if code != 200 || out["hasServerGeminiKey"] != false || out["defaultTestMode"] != true || out["testModeCapGb"] != 1.0 {
		t.Fatalf("unexpected capabilities %d %v", code, out)
	}
	_, h = newTestServer(t, map[string]string{"GEMINI_API_KEY": "real", "CUTBENCH_LOCK_FULL_MODE": "true"})
	_, out = call(t, h, "GET", "/api/system/capabilities", "")
	if out["hasServerGeminiKey"] != true || out["defaultTestMode"] != false || out["lockFullMode"] != true {
		t.Fatalf("unexpected capabilities %v", out)
	}
}

func TestLogs(t *testing.T) {
	_, h := newTestServer(t, nil)
	code, out := call(t, h, "POST", "/api/logs/record", `{"category":"  export ","level":"warn","runOutcome":"completed","tokensIn":5,"details":{"apiKey":"secret","n":1}}`)
	if code != 200 || out["ok"] != true {
		t.Fatalf("record failed %d %v", code, out)
	}
	_, doc := call(t, h, "GET", "/api/logs", "")
	entries := doc["entries"].([]any)
	entry := entries[0].(map[string]any)
	if entry["category"] != "export" || entry["level"] != "warn" || entry["summary"] != "Recorded client pipeline event." {
		t.Fatalf("unexpected entry %v", entry)
	}
	if entry["details"].(map[string]any)["apiKey"] != "[REDACTED]" {
		t.Fatalf("secrets must be redacted: %v", entry["details"])
	}
	summary := doc["summary"].(map[string]any)
	if summary["completed_runs"] != 1.0 || summary["total_tokens_in"] != 5.0 {
		t.Fatalf("unexpected summary %v", summary)
	}
	_, fresh := call(t, h, "DELETE", "/api/logs", "")
	if len(fresh["entries"].([]any)) != 0 {
		t.Fatalf("reset should empty the log")
	}
}

func TestTestConnection(t *testing.T) {
	_, h := newTestServer(t, nil)
	if code, out := call(t, h, "POST", "/api/ai/test-connection", `{"providerMode":"dry_run"}`); code != 200 || out["ok"] != true {
		t.Fatalf("dry run should be ready: %d %v", code, out)
	}
	if code, _ := call(t, h, "POST", "/api/ai/test-connection", `{}`); code != 503 {
		t.Fatalf("server Gemini without a key should be 503, got %d", code)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "Bearer k" {
			w.WriteHeader(401)
			return
		}
		w.WriteHeader(200)
	}))
	defer upstream.Close()
	// httptest listens on 127.0.0.1, which counts as this computer, so http is allowed.
	body := `{"providerMode":"custom_provider","customEndpoint":{"baseUrl":"` + upstream.URL + `/v1/chat/completions","apiKey":" k "}}`
	if code, out := call(t, h, "POST", "/api/ai/test-connection", body); code != 200 || out["ok"] != true {
		t.Fatalf("custom endpoint should connect: %d %v", code, out)
	}
	if code, out := call(t, h, "POST", "/api/ai/test-connection", `{"providerMode":"custom_provider","customEndpoint":{"baseUrl":"http://example.com"}}`); code != 502 ||
		!strings.Contains(out["message"].(string), "must use https://") {
		t.Fatalf("plain http to another computer must be refused: %d %v", code, out)
	}
}

func TestTranscribe(t *testing.T) {
	s, h := newTestServer(t, map[string]string{"GEMINI_API_KEY": "k"})
	if _, out := call(t, h, "POST", "/api/transcribe-dialogue", `{"dryRun":true}`); out["transcribed"] != false {
		t.Fatalf("dry run should skip transcription: %v", out)
	}
	var calls atomic.Int32
	s.Generate = func(_ context.Context, key, model string, _ []*genai.Content, _ *genai.GenerateContentConfig) (*genai.GenerateContentResponse, error) {
		if calls.Add(1) == 1 {
			return nil, errors.New("Error 503, UNAVAILABLE") // first call is busy, then retried
		}
		if key != "k" || model != "gemini-3.5-transcribe" {
			t.Errorf("unexpected key or model %q %q", key, model)
		}
		return geminiText("  [laughs] Let's   GO! ", 0, 0), nil
	}
	wav := strings.Repeat("A", 400)
	code, out := call(t, h, "POST", "/api/transcribe-dialogue",
		`{"slices":[{"candidate_id":"c1","start_sec":"3","end_sec":5,"wavBase64":"`+wav+`"},{"candidate_id":"c2","wavBase64":"short"}]}`)
	if code != 200 || out["transcribed"] != true {
		t.Fatalf("unexpected %d %v", code, out)
	}
	ts := out["transcripts"].([]any)
	if len(ts) != 1 || ts[0].(map[string]any)["text"] != "Let's GO!" || ts[0].(map[string]any)["start_sec"] != 3.0 {
		t.Fatalf("unexpected transcripts %v", ts)
	}
}

const twoCandidates = `[
 {"id":"a","heuristic_score":0.4,"cluster_label":"Lobby","afk_score":0.9},
 {"id":"b","heuristic_score":0.2,"signature_grade":0.95,"cluster_label":"Ace Round","spoken_excerpt":"no way"}
]`

func TestAnalyzeDryRun(t *testing.T) {
	_, h := newTestServer(t, nil)
	code, out := call(t, h, "POST", "/api/analyze-candidates", `{"presetName":"fps_clutch","titleTemplates":["{{tag}} moment"],"candidates":`+twoCandidates+`}`)
	if code != 200 {
		t.Fatalf("status %d %v", code, out)
	}
	wantReport := `Reviewed 2 highlight moments as Expert Streaming Platform Video Editor. Selected the top 2 clips anchored by "Ace Round" using fast-paced flash cuts, filtering 1 AFK/idle stretch and integrating 1 spoken dialogue moment.`
	if out["directorReport"] != wantReport {
		t.Fatalf("report\n got %q\nwant %q", out["directorReport"], wantReport)
	}
	clips := out["clip_content"].([]any)
	first := clips[0].(map[string]any)
	if first["candidate_id"] != "b" || first["text"] != "Ace Round moment" || first["score"] != 0.95 || first["generator"] != "dry-run:cluster-director" {
		t.Fatalf("unexpected first clip %v", first)
	}
	if out["introTitle"] != "ACE ROUND" || out["recommendedSeed"] != "high_energy" || out["narrative_status"] != "dry_run_verified" {
		t.Fatalf("unexpected %v", out)
	}
}

func TestAnalyzeSizeGate(t *testing.T) {
	_, h := newTestServer(t, nil)
	code, out := call(t, h, "POST", "/api/analyze-candidates", `{"sourceSizeBytes":2147483648}`)
	if code != 413 || out["canUnlockByDisablingTestMode"] != true {
		t.Fatalf("a 2 GB file in Test Mode should be blocked: %d %v", code, out)
	}
}

func TestAnalyzeGemini(t *testing.T) {
	s, h := newTestServer(t, map[string]string{"GEMINI_API_KEY": "k"})
	s.Generate = func(_ context.Context, _, model string, contents []*genai.Content, cfg *genai.GenerateContentConfig) (*genai.GenerateContentResponse, error) {
		if model != "gemini-4-hydrogen" || cfg.ResponseMIMEType != "application/json" || *cfg.Seed != 42 {
			t.Errorf("unexpected model or config")
		}
		prompt := contents[0].Parts[0].Text
		if !strings.Contains(prompt, `"candidates":[{"id":"a"`) || !strings.HasPrefix(prompt, `{"style":"High-energy`) {
			t.Errorf("prompt not built as before: %s", prompt)
		}
		if len(contents[0].Parts) != 2 {
			t.Errorf("the one valid keyframe should be attached, got %d parts", len(contents[0].Parts))
		}
		return geminiText(`{"directorReport":"Ace first.","clip_content":[{"candidate_id":"b","text":"ACE","aiScore":97,"includeInFinalCut":true,"orderIndex":0}]}`, 120, 30), nil
	}
	kf := `{"candidate_id":"b","timestamp_sec":4,"dataUrl":"data:image/jpeg;base64,` + strings.Repeat("A", 200) + `"}`
	code, out := call(t, h, "POST", "/api/analyze-candidates",
		`{"dryRun":false,"providerMode":"server_gemini","testMode":false,"keyframes":[`+kf+`,{"candidate_id":"x","dataUrl":"bad"}],"candidates":`+twoCandidates+`}`)
	if code != 200 || out["parseTier"] != "strict_json" || out["keyframesSent"] != 1.0 || out["directorReport"] != "Ace first." {
		t.Fatalf("unexpected %d %v", code, out)
	}
	if out["tokens"].(map[string]any)["input"] != 120.0 {
		t.Fatalf("tokens not reported: %v", out["tokens"])
	}
	if _, has := out["recommendedPreset"]; has {
		t.Fatalf("missing fields must stay out of the answer, as before")
	}
}

func TestAnalyzeCustomProviderRetriesWithoutPictures(t *testing.T) {
	var sawImages, sawText atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if strings.Contains(string(data), "image_url") {
			sawImages.Store(true)
			w.WriteHeader(400)
			_, _ = w.Write([]byte("model takes text only"))
			return
		}
		sawText.Store(true)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"oops not json"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}`))
	}))
	defer upstream.Close()

	_, h := newTestServer(t, nil)
	kf := `{"candidate_id":"b","dataUrl":"data:image/jpeg;base64,` + strings.Repeat("A", 200) + `"}`
	body := `{"dryRun":false,"providerMode":"custom_provider","testMode":false,"keyframes":[` + kf + `],` +
		`"customEndpoint":{"baseUrl":"` + upstream.URL + `","model":"local-llm"},"candidates":` + twoCandidates + `}`
	code, out := call(t, h, "POST", "/api/analyze-candidates", body)
	if code != 200 || !sawImages.Load() || !sawText.Load() {
		t.Fatalf("expected a retry without pictures: %d %v", code, out)
	}
	if out["narrative_status"] != "fallback" || out["narrative_fallback_reason"] != "malformed_json_fallback" {
		t.Fatalf("bad JSON should fall back: %v", out)
	}
	clips := out["clip_content"].([]any)
	if len(clips) != 2 || clips[0].(map[string]any)["text"] != "Highlight Moment #1" || clips[0].(map[string]any)["generator"] != "custom:local-llm" {
		t.Fatalf("unexpected fallback clips %v", clips)
	}

	// Test Mode blocks custom providers.
	code, _ = call(t, h, "POST", "/api/analyze-candidates", `{"dryRun":false,"providerMode":"custom_provider"}`)
	if code != 403 {
		t.Fatalf("Test Mode should block custom providers, got %d", code)
	}
}

func TestAnalyzeErrorIsLoggedAs500(t *testing.T) {
	s, h := newTestServer(t, map[string]string{"GEMINI_API_KEY": "k"})
	s.Generate = func(context.Context, string, string, []*genai.Content, *genai.GenerateContentConfig) (*genai.GenerateContentResponse, error) {
		return nil, errors.New("permission denied")
	}
	code, out := call(t, h, "POST", "/api/analyze-candidates", `{"dryRun":false,"providerMode":"server_gemini"}`)
	if code != 500 || out["error"] != "permission denied" {
		t.Fatalf("unexpected %d %v", code, out)
	}
	_, doc := call(t, h, "GET", "/api/logs", "")
	if doc["summary"].(map[string]any)["error_count"] != 1.0 {
		t.Fatalf("the error should be logged: %v", doc["summary"])
	}
}
