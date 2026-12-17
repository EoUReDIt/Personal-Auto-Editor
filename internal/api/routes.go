package api

import (
	"context"
	"encoding/base64"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"google.golang.org/genai"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/jsx"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/runlog"
)

// POST /api/ai/test-connection: checks the chosen AI without spending tokens.
func (s *Server) testConnection(w http.ResponseWriter, r *http.Request) {
	b, ok := readBody(w, r)
	if !ok {
		return
	}
	providerMode := "server_gemini"
	if v, ok := b.values["providerMode"]; ok && v != nil {
		providerMode, _ = v.(string)
	}

	if providerMode == "dry_run" || providerMode == "offline_fallback" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "tokensUsed": 0,
			"message": "Local " + providerMode + " mode ready (0 tokens, no outbound network required).",
		})
		return
	}
	if providerMode == "server_gemini" {
		if s.geminiKey() == "" {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{
				"ok": false, "tokensUsed": 0,
				"message": "Server GEMINI_API_KEY secret is not configured in environment variables.",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "tokensUsed": 0,
			"message": "Server Gemini proxy is configured and ready (model: gemini-4-hydrogen · ThinkingLevel.LOW · 0 tokens used for test).",
		})
		return
	}

	custom := b.object("customEndpoint")
	rawBaseURL, _ := custom["baseUrl"].(string)
	apiKey, _ := custom["apiKey"].(string)
	apiKey = strings.TrimSpace(apiKey)
	if rawBaseURL == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "tokensUsed": 0, "message": "Custom Base URL is required."})
		return
	}
	fail := func(err error) {
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"ok": false, "tokensUsed": 0,
			"message": "Connection check failed: " + errMessage(err, "Unable to reach AI endpoint."),
		})
	}
	safeBaseURL, err := validateSafeBaseURL(rawBaseURL)
	if err != nil {
		fail(err)
		return
	}
	modelsURL := safeBaseURL + "/models"
	if strings.HasSuffix(safeBaseURL, "/chat/completions") {
		modelsURL = strings.TrimSuffix(safeBaseURL, "/chat/completions") + "/models"
	}

	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, modelsURL, nil)
	if err != nil {
		fail(err)
		return
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	resp, err := s.HTTPClient.Do(req)
	if err != nil {
		fail(err)
		return
	}
	resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		writeJSON(w, resp.StatusCode, map[string]any{
			"ok": false, "tokensUsed": 0,
			"message": "Custom endpoint responded HTTP " + itoa(resp.StatusCode) + " at " + modelsURL + ". Check Base URL or API key.",
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "tokensUsed": 0,
		"message": "Connected to " + safeBaseURL + " (HTTP " + itoa(resp.StatusCode) + " · 0 tokens used).",
	})
}

func itoa(n int) string { return jsx.NumberString(float64(n)) }

// GET /api/logs
func (s *Server) readLogs(w http.ResponseWriter, _ *http.Request) {
	doc, err := s.Log.Read()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": errMessage(err, "Unable to read run-log.json.")})
		return
	}
	writeJSON(w, http.StatusOK, doc)
}

// POST /api/logs/record: the screens add their own events here.
func (s *Server) recordLog(w http.ResponseWriter, r *http.Request) {
	b, ok := readBody(w, r)
	if !ok {
		return
	}
	level := "info"
	if l, _ := b.str("level"); l == "warn" || l == "error" {
		level = l
	}
	category := "client_event"
	if c, ok := b.str("category"); ok && strings.TrimSpace(c) != "" {
		category = strings.TrimSpace(c)
	}
	summary := "Recorded client pipeline event."
	if v, ok := b.str("summary"); ok && strings.TrimSpace(v) != "" {
		summary = strings.TrimSpace(v)
	}
	in := runlog.Input{Source: "client", Category: category, Level: level, Summary: summary}
	in.Mode, _ = b.str("mode")
	in.ProviderMode, _ = b.str("provider_mode")
	if d, ok := b.values["dry_run"].(bool); ok {
		in.DryRun = boolPtr(d)
	}
	in.RunOutcome, _ = b.str("runOutcome")
	in.TokensIn, _ = b.values["tokensIn"].(float64)
	in.TokensOut, _ = b.values["tokensOut"].(float64)
	in.Details = b.object("details")

	doc, err := s.Log.Append(in)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": errMessage(err, "Unable to write run-log.json.")})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "log_file": doc.LogFile, "summary": doc.Summary})
}

// DELETE /api/logs
func (s *Server) resetLogs(w http.ResponseWriter, _ *http.Request) {
	doc, err := s.Log.Reset()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": errMessage(err, "Unable to reset run-log.json.")})
		return
	}
	writeJSON(w, http.StatusOK, doc)
}

var (
	bracketNotes = regexp.MustCompile(`\[[^\]]*\]`)
	noSpeechOnly = regexp.MustCompile(`(?i)^(no speech|silence|music|none|n/a)\.?$`)
	spaceRuns    = regexp.MustCompile(`\s+`)
)

type transcript struct {
	CandidateID string  `json:"candidate_id"`
	StartSec    float64 `json:"start_sec"`
	EndSec      float64 `json:"end_sec"`
	Text        string  `json:"text"`
}

// POST /api/transcribe-dialogue: turns up to 6 short WAV clips into dialogue text.
func (s *Server) transcribeDialogue(w http.ResponseWriter, r *http.Request) {
	startedAt := s.Now()
	b, ok := readBody(w, r)
	if !ok {
		return
	}
	rawSlices, _ := b.values["slices"].([]any)
	if len(rawSlices) > 6 {
		rawSlices = rawSlices[:6]
	}
	providerMode, _ := b.values["providerMode"].(string)
	if jsx.Truthy(b.values["dryRun"]) || providerMode == "dry_run" || providerMode == "offline_fallback" {
		writeJSON(w, http.StatusOK, map[string]any{"transcribed": false, "reason": "dry_run_mode", "transcripts": []any{}})
		return
	}
	apiKey := s.geminiKey()
	if apiKey == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "GEMINI_API_KEY is not configured in Settings > Secrets for dialogue transcription.",
		})
		return
	}
	if len(rawSlices) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"transcribed": true, "transcripts": []any{}})
		return
	}

	type slice struct {
		id         string
		start, end float64
		wav        string
	}
	var valid []slice
	for _, raw := range rawSlices {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, idOK := m["candidate_id"].(string)
		wav, wavOK := m["wavBase64"].(string)
		if !idOK || !wavOK || jsx.Len(wav) <= 200 || jsx.Len(wav) > 2_600_000 {
			continue
		}
		valid = append(valid, slice{id, jsx.NumberOrZero(m["start_sec"]), jsx.NumberOrZero(m["end_sec"]), wav})
	}

	prompt := "Transcribe ONLY genuine spoken human dialogue/voiceover in this short video clip. Return clean natural text with punctuation. If there is only gameplay SFX, music, or silence with NO spoken words, return an empty string."
	transcribe := func(sl slice) transcript {
		out := transcript{sl.id, sl.start, sl.end, ""}
		audio, err := base64.StdEncoding.DecodeString(sl.wav)
		if err != nil {
			return out
		}
		contents := []*genai.Content{genai.NewContentFromParts([]*genai.Part{
			genai.NewPartFromBytes(audio, "audio/wav"),
			genai.NewPartFromText(prompt),
		}, genai.RoleUser)}
		resp, err := s.withRetry(r.Context(), func() (*genai.GenerateContentResponse, error) {
			return s.Generate(r.Context(), apiKey, "gemini-3.5-transcribe", contents, nil)
		})
		if err != nil || resp == nil {
			return out
		}
		text := bracketNotes.ReplaceAllString(resp.Text(), "")
		text = noSpeechOnly.ReplaceAllString(text, "")
		out.Text = jsx.Trim(spaceRuns.ReplaceAllString(text, " "))
		return out
	}

	transcripts := []transcript{}
	// Two clips at a time keeps it quick without bursting the rate limit.
	for i := 0; i < len(valid); i += 2 {
		batch := valid[i:min(i+2, len(valid))]
		results := make([]transcript, len(batch))
		var wg sync.WaitGroup
		for j, sl := range batch {
			wg.Add(1)
			go func() {
				defer wg.Done()
				results[j] = transcribe(sl)
			}()
		}
		wg.Wait()
		for _, t := range results {
			if jsx.Len(t.Text) >= 2 {
				transcripts = append(transcripts, t)
			}
		}
	}

	_, _ = s.Log.Append(runlog.Input{
		Source: "server", Category: "dialogue_transcribe", Level: "info",
		ProviderMode: "server_gemini", RunOutcome: "completed",
		Summary: "Gemini 3.5 Transcribe analyzed " + itoa(len(valid)) + " highlight audio slices and extracted spoken dialogue for " + itoa(len(transcripts)) + " clips.",
		Details: map[string]any{
			"model":             "gemini-3.5-transcribe",
			"slices_received":   len(valid),
			"transcripts_found": len(transcripts),
			"duration_ms":       s.Now().Sub(startedAt).Milliseconds(),
		},
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"transcribed": true, "model": "gemini-3.5-transcribe", "transcripts": transcripts,
	})
}
