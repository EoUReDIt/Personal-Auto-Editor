// Package aiparse is the Go version of src/engine/aiResponseParser.ts
// (parseAiJsonWithFallback): it reads an AI model's JSON answer, tolerating
// code fences and extra text, and never fails, falling back to plain titles.
package aiparse

import (
	"encoding/json"
	"math"
	"regexp"
	"strings"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/jsx"
)

// ClipItem is one clip the AI graded. Nil fields were missing or invalid.
type ClipItem struct {
	CandidateID            any      `json:"candidate_id,omitempty"`
	Text                   string   `json:"text"`
	Caption                *string  `json:"caption,omitempty"`
	NarrativePrimaryFamily *string  `json:"narrative_primary_family,omitempty"`
	Score                  *float64 `json:"score,omitempty"`
	IncludeInFinalCut      *bool    `json:"includeInFinalCut,omitempty"`
	OrderIndex             *float64 `json:"orderIndex,omitempty"`
	SuggestedStartSec      *float64 `json:"suggestedStartSec,omitempty"`
	SuggestedEndSec        *float64 `json:"suggestedEndSec,omitempty"`
	CropPosition           *string  `json:"cropPosition,omitempty"`
	HorizontalPosition     *string  `json:"horizontalPosition,omitempty"`
}

// Result is the parsed answer and which reading of it worked.
type Result struct {
	ClipContent           []ClipItem `json:"clip_content"`
	ParseTier             string     `json:"parseTier"`
	RecommendedPreset     *string    `json:"recommendedPreset,omitempty"`
	RecommendedReason     *string    `json:"recommendedReason,omitempty"`
	RecommendedSeed       *string    `json:"recommendedSeed,omitempty"`
	RecommendedTransition *string    `json:"recommendedTransition,omitempty"`
	IntroTitle            *string    `json:"introTitle,omitempty"`
	OutroTitle            *string    `json:"outroTitle,omitempty"`
	DirectorReport        *string    `json:"directorReport,omitempty"`
}

var (
	validPresets = map[string]bool{
		"default": true, "fps_clutch": true, "story_rpg": true,
		"afk_cleanup": true, "coop_chaos": true, "podcast_tutorial": true,
	}
	validSeeds       = map[string]bool{"balanced": true, "high_energy": true, "alternate_takes": true, "hook_first": true}
	validTransitions = map[string]bool{"auto": true, "crossfade": true, "flash_cut": true, "dip_to_black": true, "hard_cut": true}

	fenceStart = regexp.MustCompile(`(?i)^` + "```" + `(?:json)?\s*`)
	fenceEnd   = regexp.MustCompile(`(?i)\s*` + "```" + `$`)
)

func strPtr(s string) *string { return &s }

func nonEmptyTrimmed(v any, limit int) *string {
	s, ok := v.(string)
	if !ok {
		return nil
	}
	s = jsx.Trim(s)
	if s == "" {
		return nil
	}
	if limit > 0 {
		s = jsx.Slice(s, limit)
	}
	return &s
}

func fromSet(v any, set map[string]bool) *string {
	s, ok := v.(string)
	if !ok {
		return nil
	}
	s = jsx.Trim(s)
	if !set[s] {
		return nil
	}
	return &s
}

func applyRecommendation(r *Result, raw any) {
	rec, ok := raw.(map[string]any)
	if !ok {
		return
	}
	r.RecommendedPreset = fromSet(rec["recommendedPreset"], validPresets)
	r.RecommendedReason = nonEmptyTrimmed(rec["recommendedReason"], 0)
	r.RecommendedSeed = fromSet(rec["recommendedSeed"], validSeeds)
	r.RecommendedTransition = fromSet(rec["recommendedTransition"], validTransitions)
	r.IntroTitle = nonEmptyTrimmed(rec["introTitle"], 64)
	r.OutroTitle = nonEmptyTrimmed(rec["outroTitle"], 64)
	r.DirectorReport = nonEmptyTrimmed(rec["directorReport"], 640)
}

func finite(v any) (float64, bool) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func normalizeItems(raw any) []ClipItem {
	var list []any
	switch t := raw.(type) {
	case []any:
		list = t
	case map[string]any:
		if arr, ok := t["clip_content"].([]any); ok {
			list = arr
		}
	}

	valid := []ClipItem{}
	for _, item := range list {
		rec, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id, _ := rec["candidate_id"].(string)
		id = jsx.Trim(id)
		text, _ := rec["text"].(string)
		text = jsx.Trim(text)
		if id == "" || text == "" {
			continue
		}
		out := ClipItem{CandidateID: id, Text: text}

		if c, ok := rec["caption"].(string); ok {
			c = jsx.Trim(c)
			if jsx.Len(c) >= 2 {
				out.Caption = strPtr(jsx.Slice(c, 90))
			}
		}
		if f, ok := rec["narrative_primary_family"].(string); ok {
			out.NarrativePrimaryFamily = strPtr(jsx.Trim(f))
		}
		rawScore := rec["score"]
		if _, isNum := rec["aiScore"].(float64); isNum {
			rawScore = rec["aiScore"]
		}
		if f, ok := finite(rawScore); ok {
			out.Score = &f
		}
		if b, ok := rec["includeInFinalCut"].(bool); ok {
			out.IncludeInFinalCut = &b
		}
		if f, ok := finite(rec["orderIndex"]); ok {
			r := jsx.Round(f)
			out.OrderIndex = &r
		}
		if f, ok := finite(rec["suggestedStartSec"]); ok {
			r := jsx.ToFixed(f, 2)
			out.SuggestedStartSec = &r
		}
		if f, ok := finite(rec["suggestedEndSec"]); ok {
			r := jsx.ToFixed(f, 2)
			out.SuggestedEndSec = &r
		}
		if p, ok := rec["cropPosition"].(string); ok && (p == "top" || p == "center" || p == "bottom") {
			out.CropPosition = strPtr(p)
		}
		if p, ok := rec["horizontalPosition"].(string); ok && (p == "left" || p == "center" || p == "right") {
			out.HorizontalPosition = strPtr(p)
		}
		valid = append(valid, out)
	}
	return valid
}

func decode(s string) (any, bool) {
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		return nil, false
	}
	return v, true
}

// Parse reads rawText. fallbackIDs are the candidates' id values, used for
// plain titles ("<template> #1", ...) when nothing usable came back.
func Parse(rawText string, fallbackIDs []any, fallbackTemplate string) Result {
	cleaned := jsx.Trim(rawText)
	cleaned = fenceStart.ReplaceAllString(cleaned, "")
	cleaned = fenceEnd.ReplaceAllString(cleaned, "")
	cleaned = jsx.Trim(cleaned)

	// Tier 1: the whole text is JSON.
	if parsed, ok := decode(cleaned); ok {
		if items := normalizeItems(parsed); len(items) > 0 {
			r := Result{ClipContent: items, ParseTier: "strict_json"}
			applyRecommendation(&r, parsed)
			return r
		}
	}

	// Tier 2: from the first { to the last }.
	if start, end := strings.Index(cleaned, "{"), strings.LastIndex(cleaned, "}"); start >= 0 && end > start {
		if parsed, ok := decode(cleaned[start : end+1]); ok {
			if items := normalizeItems(parsed); len(items) > 0 {
				r := Result{ClipContent: items, ParseTier: "regex_object"}
				applyRecommendation(&r, parsed)
				return r
			}
		}
	}

	// Tier 3: from the first [ to the last ].
	if start, end := strings.Index(cleaned, "["), strings.LastIndex(cleaned, "]"); start >= 0 && end > start {
		if parsed, ok := decode(cleaned[start : end+1]); ok {
			if items := normalizeItems(parsed); len(items) > 0 {
				return Result{ClipContent: items, ParseTier: "regex_array"}
			}
		}
	}

	// Plain fallback so the pipeline never stalls (score 0.30).
	items := make([]ClipItem, 0, len(fallbackIDs))
	for i, id := range fallbackIDs {
		score := 0.3
		items = append(items, ClipItem{
			CandidateID:            id,
			Text:                   fallbackTemplate + " #" + jsx.NumberString(float64(i+1)),
			NarrativePrimaryFamily: strPtr("Highlight"),
			Score:                  &score,
			CropPosition:           strPtr("center"),
			HorizontalPosition:     strPtr("center"),
		})
	}
	return Result{ClipContent: items, ParseTier: "deterministic_fallback"}
}
