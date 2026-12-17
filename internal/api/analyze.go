package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"google.golang.org/genai"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/aiparse"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/jsx"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/limits"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/personas"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/runlog"
)

const defaultStyle = "High-energy gaming highlight titles under 55 chars."

type keyframe struct {
	CandidateID  string
	TimestampSec float64
	Base64Data   string
	DataURL      string
}

// sanitizeKeyframes keeps at most 8 JPEG keyframes of a sensible size.
func sanitizeKeyframes(raw any) []keyframe {
	list, _ := raw.([]any)
	valid := []keyframe{}
	const prefix = "data:image/jpeg;base64,"
	for _, item := range list {
		if len(valid) >= 8 {
			break
		}
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		dataURL, urlOK := m["dataUrl"].(string)
		id, idOK := m["candidate_id"].(string)
		if !urlOK || !idOK || !strings.HasPrefix(dataURL, prefix) {
			continue
		}
		data := dataURL[len(prefix):]
		if jsx.Len(data) < 100 || jsx.Len(data) > 220_000 {
			continue
		}
		valid = append(valid, keyframe{id, jsx.NumberOrZero(m["timestamp_sec"]), data, dataURL})
	}
	return valid
}

// candidate keeps a candidate's original JSON (sent to the AI unchanged) and
// the few values the server reads itself.
type candidate struct {
	raw    json.RawMessage
	values map[string]any
}

func (c candidate) num(key string) (float64, bool) {
	f, ok := c.values[key].(float64)
	return f, ok
}

// grade is `signature_grade ?? heuristic_score` (nil when both are missing).
func (c candidate) grade() any {
	if v, ok := c.values["signature_grade"]; ok && v != nil {
		return v
	}
	return c.values["heuristic_score"]
}

// promptPayload is the JSON the AI receives, in the same key order as before.
type promptPayload struct {
	Style                json.RawMessage   `json:"style"`
	PresetName           json.RawMessage   `json:"preset_name"`
	CuttingRules         json.RawMessage   `json:"cutting_rules"`
	FramingTemplateID    json.RawMessage   `json:"framing_template_id"`
	FramingGuidance      json.RawMessage   `json:"framing_guidance"`
	ClusterSummary       []json.RawMessage `json:"cluster_summary"`
	GPUContext           json.RawMessage   `json:"gpu_context"`
	AudioExcitementPeaks []json.RawMessage `json:"audio_excitement_peaks"`
	KeyframesAttached    []kfRef           `json:"keyframes_attached"`
	Candidates           []json.RawMessage `json:"candidates"`
}

type kfRef struct {
	CandidateID  string  `json:"candidate_id"`
	TimestampSec float64 `json:"timestamp_sec"`
}

// clipOut is one clip in the answer to the screens.
type clipOut struct {
	CandidateID            any      `json:"candidate_id,omitempty"`
	ContentType            string   `json:"content_type"`
	Text                   string   `json:"text"`
	Caption                *string  `json:"caption,omitempty"`
	NarrativePrimaryFamily *string  `json:"narrative_primary_family,omitempty"`
	Score                  any      `json:"score,omitempty"`
	IncludeInFinalCut      *bool    `json:"includeInFinalCut,omitempty"`
	OrderIndex             *float64 `json:"orderIndex,omitempty"`
	SuggestedStartSec      *float64 `json:"suggestedStartSec,omitempty"`
	SuggestedEndSec        *float64 `json:"suggestedEndSec,omitempty"`
	CropPosition           *string  `json:"cropPosition,omitempty"`
	HorizontalPosition     *string  `json:"horizontalPosition,omitempty"`
	Generator              string   `json:"generator"`
}

func liveClips(items []aiparse.ClipItem, generator string) []clipOut {
	out := make([]clipOut, 0, len(items))
	for _, it := range items {
		c := clipOut{
			CandidateID: it.CandidateID, ContentType: "title", Text: it.Text,
			Caption: it.Caption, NarrativePrimaryFamily: it.NarrativePrimaryFamily,
			IncludeInFinalCut: it.IncludeInFinalCut, OrderIndex: it.OrderIndex,
			SuggestedStartSec: it.SuggestedStartSec, SuggestedEndSec: it.SuggestedEndSec,
			CropPosition: it.CropPosition, HorizontalPosition: it.HorizontalPosition,
			Generator: generator,
		}
		if it.Score != nil {
			c.Score = *it.Score
		}
		out = append(out, c)
	}
	return out
}

func liveResponse(parsed aiparse.Result, personaID, personaName string, tokensIn, tokensOut float64, analyzed int, clips []clipOut) map[string]any {
	status := "completed"
	var fallbackReason any
	if parsed.ParseTier == "deterministic_fallback" {
		status = "fallback"
		fallbackReason = "malformed_json_fallback"
	}
	resp := map[string]any{
		"narrative_status":          status,
		"narrative_fallback_reason": fallbackReason,
		"parseTier":                 parsed.ParseTier,
		"personaId":                 personaID,
		"personaName":               personaName,
		"tokens":                    map[string]any{"input": tokensIn, "output": tokensOut},
		"candidatesAnalyzed":        analyzed,
		"clip_content":              clips,
	}
	for key, val := range map[string]*string{
		"directorReport": parsed.DirectorReport, "recommendedPreset": parsed.RecommendedPreset,
		"recommendedReason": parsed.RecommendedReason, "recommendedSeed": parsed.RecommendedSeed,
		"recommendedTransition": parsed.RecommendedTransition, "introTitle": parsed.IntroTitle,
		"outroTitle": parsed.OutroTitle,
	} {
		if val != nil {
			resp[key] = *val
		}
	}
	return resp
}

var tagPlaceholder = regexp.MustCompile(`\{\{\s*tag\s*\}\}`)

func plural(n int, word, suffix string) string {
	if n == 1 {
		return word
	}
	return word + suffix
}

// POST /api/analyze-candidates: the AI director grades and orders the highlight candidates.
func (s *Server) analyzeCandidates(w http.ResponseWriter, r *http.Request) {
	startedAt := s.Now()
	b, ok := readBody(w, r)
	if !ok {
		return
	}
	elapsed := func() int64 { return s.Now().Sub(startedAt).Milliseconds() }

	isTestMode := true
	if v, ok := b.values["testMode"]; ok && v != nil {
		isTestMode = jsx.Truthy(v)
	}
	dryRun := true
	if v, ok := b.values["dryRun"]; ok && v != nil {
		dryRun = jsx.Truthy(v)
	}
	providerMode := "dry_run"
	if v, ok := b.values["providerMode"]; ok && v != nil {
		providerMode, _ = v.(string)
	}
	modeTag := "full_mode_50gb"
	if isTestMode {
		modeTag = "test_mode_1gb"
	}
	personaID := personas.DefaultID
	if v, ok := b.str("personaId"); ok && strings.TrimSpace(v) != "" {
		personaID = strings.TrimSpace(v)
	}
	personaName := personas.Defaults[0].Name
	if v, ok := b.str("personaName"); ok && jsx.Trim(v) != "" {
		personaName = jsx.Slice(jsx.Trim(v), 80)
	}
	customPrompt, _ := b.str("customSystemPrompt")
	systemInstruction := personas.BuildDirectorSystemInstruction(customPrompt, personaName)

	logEntry := func(in runlog.Input) {
		in.Source, in.Mode = "server", modeTag
		if in.ProviderMode == "" {
			in.ProviderMode = providerMode
		}
		_, _ = s.Log.Append(in)
	}

	err := func() error {
		lim := limits.For(isTestMode)

		if size, ok := b.values["sourceSizeBytes"].(float64); ok && size > 0 {
			gate := limits.EvaluateFileSize(size, isTestMode)
			if !gate.Allowed {
				logEntry(runlog.Input{
					Category: "api_analyze", Level: "warn", DryRun: boolPtr(dryRun), RunOutcome: "blocked",
					Summary: "Blocked /api/analyze-candidates by " + lim.ModeLabel + " size gate (" +
						jsx.NumberString(gate.FileSizeGB) + " GB / " + jsx.NumberString(gate.ActiveCapGB) + " GB).",
					Details: map[string]any{
						"http_status": 413, "source_size_bytes": size,
						"can_unlock_by_disabling_test_mode": gate.CanUnlockByDisablingTestMode,
						"duration_ms":                       elapsed(),
					},
				})
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
					"error": gate.Message, "canUnlockByDisablingTestMode": gate.CanUnlockByDisablingTestMode,
					"activeCapGb": gate.ActiveCapGB, "fullCapGb": gate.FullCapGB,
				})
				return nil
			}
		}

		rawCandidates := b.rawList("candidates")
		valueCandidates, _ := b.values["candidates"].([]any)
		incoming := len(valueCandidates)
		capped := []candidate{}
		for i := 0; i < len(valueCandidates) && i < lim.MaxCandidatesToAnalyze; i++ {
			m, _ := valueCandidates[i].(map[string]any)
			capped = append(capped, candidate{raw: rawCandidates[i], values: m})
		}
		rawCapped := make([]json.RawMessage, len(capped))
		fallbackIDs := make([]any, len(capped))
		for i, c := range capped {
			rawCapped[i] = c.raw
			fallbackIDs[i] = c.values["id"]
		}

		templates := []string{}
		if list, ok := b.values["titleTemplates"].([]any); ok {
			for _, t := range list {
				if s, ok := t.(string); ok {
					templates = append(templates, s)
				} else {
					templates = append(templates, "")
				}
			}
		}
		if len(templates) == 0 {
			templates = []string{"This {{ tag }} Moment is Actually Insane"}
		}
		presetName, _ := b.str("presetName")

		// Zero-token path for Dry Run and Offline Fallback.
		if dryRun || providerMode == "dry_run" || providerMode == "offline_fallback" {
			reason := "dry_run_zero_token_mode"
			status := "dry_run_verified"
			if providerMode == "offline_fallback" {
				reason, status = "offline_fallback", "fallback"
			}
			shownPreset := any("default")
			if v, ok := b.values["presetName"]; ok && v != nil {
				shownPreset = v
			}
			logEntry(runlog.Input{
				Category: "api_analyze", Level: "info", DryRun: boolPtr(dryRun), RunOutcome: "completed",
				Summary: "Completed zero-token " + providerMode + " analysis for " + itoa(len(capped)) + " candidates.",
				Details: map[string]any{
					"http_status": 200, "preset_name": shownPreset,
					"framing_template_id": b.values["framingTemplateId"],
					"incoming_candidates": incoming, "candidates_analyzed": len(capped),
					"fallback_reason": reason, "duration_ms": elapsed(),
				},
			})

			ranked := append([]candidate(nil), capped...)
			gradeOf := func(c candidate) float64 {
				if f, ok := c.grade().(float64); ok {
					return f
				}
				return 0
			}
			hasGrade := func(c candidate) bool { _, ok := c.grade().(float64); return ok }
			sort.SliceStable(ranked, func(i, j int) bool {
				if !hasGrade(ranked[i]) || !hasGrade(ranked[j]) {
					return false // JS compares a missing grade as NaN, which keeps the order
				}
				return gradeOf(ranked[i]) > gradeOf(ranked[j])
			})

			topLabel := "Peak Highlights"
			if len(ranked) > 0 {
				if l, ok := ranked[0].values["cluster_label"].(string); ok && l != "" {
					topLabel = l
				}
			}
			isFast := presetName == "fps_clutch" || presetName == "coop_chaos"
			picked := min(len(capped), min(6, lim.MaxCandidatesToAnalyze))
			afkSkipped, spoken := 0, 0
			for _, c := range capped {
				if f, ok := c.num("afk_score"); ok && f >= 0.7 {
					afkSkipped++
				}
				if s, ok := c.values["spoken_excerpt"].(string); ok && jsx.Trim(s) != "" {
					spoken++
				}
			}
			pacing := "hook-first pacing"
			if isFast {
				pacing = "fast-paced flash cuts"
			}
			report := "Reviewed " + itoa(len(capped)) + " highlight moments as " + personaName + ". Selected the top " +
				itoa(picked) + " clips anchored by \"" + topLabel + "\" using " + pacing
			if afkSkipped > 0 {
				report += ", filtering " + itoa(afkSkipped) + " AFK/idle " + plural(afkSkipped, "stretch", "es")
			}
			if spoken > 0 {
				report += " and integrating " + itoa(spoken) + " spoken dialogue " + plural(spoken, "moment", "s")
			}
			report += "."

			generator := "dry-run:cluster-director"
			if !dryRun {
				shown := "default"
				if v, ok := b.values["presetName"]; ok && v != nil {
					shown = fmt.Sprint(v)
				}
				generator = "cluster:" + shown
			}
			clips := make([]clipOut, 0, len(ranked))
			for idx, c := range ranked {
				label, _ := c.values["cluster_label"].(string)
				if label == "" {
					label = "Highlight"
				}
				include := idx < picked
				order := float64(idx)
				clips = append(clips, clipOut{
					CandidateID: c.values["id"], ContentType: "title",
					Text:  tagPlaceholder.ReplaceAllLiteralString(templates[idx%len(templates)], label),
					Score: c.grade(), IncludeInFinalCut: &include, OrderIndex: &order, Generator: generator,
				})
			}
			seed, transition := "hook_first", "crossfade"
			if isFast {
				seed, transition = "high_energy", "flash_cut"
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"narrative_status": status, "narrative_fallback_reason": reason,
				"tokens": map[string]any{"input": 0, "output": 0}, "candidatesAnalyzed": len(capped),
				"personaId": personaID, "personaName": personaName, "directorReport": report,
				"recommendedSeed": seed, "recommendedTransition": transition,
				"introTitle": strings.ToUpper(topLabel), "outroTitle": "FINAL CUT COMPLETE",
				"clip_content": clips,
			})
			return nil
		}

		keyframes := sanitizeKeyframes(b.values["keyframes"])
		peaks := b.rawList("audioExcitementPeaks")
		if len(peaks) > 24 {
			peaks = peaks[:24]
		}
		refs := make([]kfRef, len(keyframes))
		for i, kf := range keyframes {
			refs[i] = kfRef{kf.CandidateID, kf.TimestampSec}
		}
		payload := promptPayload{
			Style:                b.rawOr("narrativePromptStyle", defaultStyle),
			PresetName:           b.rawOr("presetName", "default"),
			CuttingRules:         b.rawOr("cuttingRules", nil),
			FramingTemplateID:    b.rawOr("framingTemplateId", nil),
			FramingGuidance:      b.rawOr("framingGuidance", nil),
			ClusterSummary:       b.rawList("clusterSummary"),
			GPUContext:           b.rawOr("gpuSummary", nil),
			AudioExcitementPeaks: peaks,
			KeyframesAttached:    refs,
			Candidates:           rawCapped,
		}
		payloadJSON, err := json.Marshal(payload)
		if err != nil {
			return err
		}

		if providerMode == "custom_provider" {
			return s.analyzeWithCustomProvider(w, r, b, lim, logEntry, elapsed, keyframes, payloadJSON, len(peaks), capped, fallbackIDs, systemInstruction, personaID, personaName)
		}
		return s.analyzeWithGemini(w, r, logEntry, elapsed, keyframes, payloadJSON, len(peaks), capped, fallbackIDs, systemInstruction, personaID, personaName)
	}()

	if err != nil {
		message := errMessage(err, "Unexpected server error.")
		logEntry(runlog.Input{
			Category: "provider_error", Level: "error", DryRun: boolPtr(dryRun), RunOutcome: "error",
			Summary: "Unhandled error in /api/analyze-candidates: " + message,
			Details: map[string]any{"http_status": 500, "error_name": "Error", "duration_ms": elapsed()},
		})
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": message})
	}
}

func (s *Server) analyzeWithCustomProvider(
	w http.ResponseWriter, r *http.Request, b body, lim limits.Limits,
	logEntry func(runlog.Input), elapsed func() int64,
	keyframes []keyframe, payloadJSON []byte, peaksSent int,
	capped []candidate, fallbackIDs []any, systemInstruction, personaID, personaName string,
) error {
	providerMode := "custom_provider"
	if !lim.AllowLocalAIBridge {
		logEntry(runlog.Input{
			Category: "api_analyze", Level: "warn", DryRun: boolPtr(false), RunOutcome: "blocked",
			Summary: "Custom Provider request blocked because 1 GB Test Mode is enabled.",
			Details: map[string]any{"http_status": 403, "duration_ms": elapsed()},
		})
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "Custom Provider mode requires Full Mode (disable 1 GB Test Mode first)."})
		return nil
	}
	custom := b.object("customEndpoint")
	rawBaseURL, _ := custom["baseUrl"].(string)
	model, _ := custom["model"].(string)
	model = strings.TrimSpace(model)
	apiKey, _ := custom["apiKey"].(string)
	apiKey = strings.TrimSpace(apiKey)

	if rawBaseURL == "" || model == "" {
		logEntry(runlog.Input{
			Category: "provider_error", Level: "error", DryRun: boolPtr(false), RunOutcome: "error",
			Summary: "Custom Provider missing required Base URL or Model ID.",
			Details: map[string]any{
				"http_status": 400, "base_url_provided": rawBaseURL != "",
				"model_provided": model != "", "has_custom_api_key": apiKey != "",
			},
		})
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Custom Base URL and Model ID are required for Custom Provider mode."})
		return nil
	}
	safeBaseURL, err := validateSafeBaseURL(rawBaseURL)
	if err != nil {
		return err
	}
	endpoint := safeBaseURL
	if !strings.HasSuffix(endpoint, "/chat/completions") {
		endpoint += "/chat/completions"
	}
	isLocal := strings.Contains(safeBaseURL, "localhost") || strings.Contains(safeBaseURL, "127.0.0.1") || strings.Contains(safeBaseURL, "::1")
	timeout := 85 * time.Second
	if isLocal {
		timeout = 300 * time.Second
	}
	systemContent := systemInstruction + "\nReturn strict JSON matching this shape: {\"directorReport\":\"...\",\"recommendedPreset\":\"...\",\"recommendedReason\":\"...\",\"recommendedSeed\":\"hook_first\",\"recommendedTransition\":\"flash_cut\",\"introTitle\":\"...\",\"outroTitle\":\"...\",\"clip_content\":[{\"candidate_id\":\"...\",\"content_type\":\"title\",\"text\":\"...\",\"caption\":\"...\",\"narrative_primary_family\":\"...\",\"aiScore\":92,\"includeInFinalCut\":true,\"orderIndex\":0,\"suggestedStartSec\":12.5,\"suggestedEndSec\":28.0,\"cropPosition\":\"top|center|bottom\",\"horizontalPosition\":\"left|center|right\"}]}."

	send := func(includeImages bool) (*http.Response, []byte, error) {
		var userContent any = string(payloadJSON)
		if includeImages && len(keyframes) > 0 {
			parts := []any{map[string]any{"type": "text", "text": string(payloadJSON)}}
			for _, kf := range keyframes {
				parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": kf.DataURL}})
			}
			userContent = parts
		}
		reqBody, err := json.Marshal(map[string]any{
			"model": model, "temperature": 0.2,
			"response_format": map[string]any{"type": "json_object"},
			"messages": []any{
				map[string]any{"role": "system", "content": systemContent},
				map[string]any{"role": "user", "content": userContent},
			},
		})
		if err != nil {
			return nil, nil, err
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(reqBody)))
		if err != nil {
			return nil, nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		if apiKey != "" {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
		resp, err := s.HTTPClient.Do(req)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, nil, errors.New("This operation was aborted")
			}
			return nil, nil, err
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		return resp, data, err
	}

	resp, data, err := send(len(keyframes) > 0)
	if err != nil {
		return err
	}
	// A text-only model may refuse pictures with 400 or 422: try again without them.
	if (resp.StatusCode == 400 || resp.StatusCode == 422) && len(keyframes) > 0 {
		if resp, data, err = send(false); err != nil {
			return err
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		errText := string(data)
		logEntry(runlog.Input{
			Category: "provider_error", Level: "error", DryRun: boolPtr(false), RunOutcome: "error",
			Summary: "Custom provider (" + model + ") returned HTTP " + itoa(resp.StatusCode) + ".",
			Details: map[string]any{
				"http_status": resp.StatusCode, "endpoint": endpoint, "model": model,
				"has_custom_api_key": apiKey != "", "upstream_error_preview": jsx.Slice(errText, 400),
				"duration_ms": elapsed(),
			},
		})
		writeJSON(w, resp.StatusCode, map[string]any{
			"error": "Custom provider returned HTTP " + itoa(resp.StatusCode) + ": " + jsx.Slice(errText, 240),
		})
		return nil
	}

	var completion struct {
		Choices []struct {
			Message struct {
				Content *string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     float64 `json:"prompt_tokens"`
			CompletionTokens float64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(data, &completion); err != nil {
		return err
	}
	rawText := "{}"
	if len(completion.Choices) > 0 && completion.Choices[0].Message.Content != nil {
		rawText = *completion.Choices[0].Message.Content
	}
	parsed := aiparse.Parse(rawText, fallbackIDs, "Highlight Moment")
	tokensIn, tokensOut := completion.Usage.PromptTokens, completion.Usage.CompletionTokens

	logEntry(runlog.Input{
		Category: "api_analyze", Level: "info", DryRun: boolPtr(false), ProviderMode: providerMode,
		RunOutcome: "completed", TokensIn: tokensIn, TokensOut: tokensOut,
		Summary: "Live Custom Provider (" + model + ") analyzed " + itoa(len(capped)) + " candidates (" + parsed.ParseTier + ").",
		Details: map[string]any{
			"http_status": 200, "endpoint": endpoint, "model": model, "persona_name": personaName,
			"parse_tier": parsed.ParseTier, "audio_peaks_sent": peaksSent,
			"has_custom_api_key": apiKey != "", "candidates_analyzed": len(capped),
			"titles_returned": len(parsed.ClipContent), "tokens_in": tokensIn, "tokens_out": tokensOut,
			"duration_ms": elapsed(),
		},
	})
	writeJSON(w, http.StatusOK, liveResponse(parsed, personaID, personaName, tokensIn, tokensOut, len(capped), liveClips(parsed.ClipContent, "custom:"+model)))
	return nil
}

func directorSchema() *genai.Schema {
	str := &genai.Schema{Type: genai.TypeString}
	num := &genai.Schema{Type: genai.TypeNumber}
	return &genai.Schema{
		Type: genai.TypeObject,
		Properties: map[string]*genai.Schema{
			"directorReport": str, "recommendedPreset": str, "recommendedReason": str,
			"recommendedSeed": str, "recommendedTransition": str, "introTitle": str, "outroTitle": str,
			"clip_content": {
				Type: genai.TypeArray,
				Items: &genai.Schema{
					Type: genai.TypeObject,
					Properties: map[string]*genai.Schema{
						"candidate_id": str, "text": str, "caption": str, "narrative_primary_family": str,
						"aiScore": num, "includeInFinalCut": {Type: genai.TypeBoolean},
						"orderIndex": {Type: genai.TypeInteger}, "suggestedStartSec": num, "suggestedEndSec": num,
						"cropPosition": str, "horizontalPosition": str,
					},
				},
			},
		},
	}
}

func (s *Server) analyzeWithGemini(
	w http.ResponseWriter, r *http.Request,
	logEntry func(runlog.Input), elapsed func() int64,
	keyframes []keyframe, payloadJSON []byte, peaksSent int,
	capped []candidate, fallbackIDs []any, systemInstruction, personaID, personaName string,
) error {
	apiKey := s.geminiKey()
	if apiKey == "" {
		logEntry(runlog.Input{
			Category: "provider_error", Level: "error", DryRun: boolPtr(false), RunOutcome: "error",
			Summary: "Server Gemini call failed because GEMINI_API_KEY is not configured.",
			Details: map[string]any{"http_status": 503, "duration_ms": elapsed()},
		})
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "GEMINI_API_KEY is not configured in Settings > Secrets. Switch to Dry Run or Offline Fallback for zero-token operation.",
		})
		return nil
	}

	parts := []*genai.Part{genai.NewPartFromText(string(payloadJSON))}
	for _, kf := range keyframes {
		img, err := base64.StdEncoding.DecodeString(kf.Base64Data)
		if err != nil {
			continue
		}
		parts = append(parts, genai.NewPartFromBytes(img, "image/jpeg"))
	}
	seed := int32(42)
	cfg := &genai.GenerateContentConfig{
		// gemini-4-hydrogen takes a thinking level and a seed, not temperature.
		ThinkingConfig:    &genai.ThinkingConfig{ThinkingLevel: genai.ThinkingLevelLow},
		Seed:              &seed,
		SystemInstruction: genai.NewContentFromText(systemInstruction, genai.RoleUser),
		ResponseMIMEType:  "application/json",
		ResponseSchema:    directorSchema(),
	}
	contents := []*genai.Content{genai.NewContentFromParts(parts, genai.RoleUser)}
	resp, err := s.withRetry(r.Context(), func() (*genai.GenerateContentResponse, error) {
		return s.Generate(r.Context(), apiKey, "gemini-4-hydrogen", contents, cfg)
	})
	if err != nil {
		return err
	}
	text := "{}"
	if resp != nil {
		if t := resp.Text(); t != "" {
			text = t
		}
	}
	parsed := aiparse.Parse(jsx.Trim(text), fallbackIDs, "Highlight Moment")
	var tokensIn, tokensOut float64
	if resp != nil && resp.UsageMetadata != nil {
		tokensIn = float64(resp.UsageMetadata.PromptTokenCount)
		tokensOut = float64(resp.UsageMetadata.CandidatesTokenCount)
	}

	logEntry(runlog.Input{
		Category: "api_analyze", Level: "info", DryRun: boolPtr(false), RunOutcome: "completed",
		TokensIn: tokensIn, TokensOut: tokensOut,
		Summary: "Live Server Gemini (gemini-4-hydrogen) analyzed " + itoa(len(capped)) + " candidates with " +
			itoa(len(keyframes)) + " vision keyframes (" + parsed.ParseTier + ").",
		Details: map[string]any{
			"http_status": 200, "model": "gemini-4-hydrogen", "persona_name": personaName,
			"parse_tier": parsed.ParseTier, "audio_peaks_sent": peaksSent, "keyframes_sent": len(keyframes),
			"candidates_analyzed": len(capped), "titles_returned": len(parsed.ClipContent),
			"tokens_in": tokensIn, "tokens_out": tokensOut, "duration_ms": elapsed(),
		},
	})
	out := liveResponse(parsed, personaID, personaName, tokensIn, tokensOut, len(capped), liveClips(parsed.ClipContent, "server:gemini-4-hydrogen"))
	out["keyframesSent"] = len(keyframes)
	writeJSON(w, http.StatusOK, out)
	return nil
}
