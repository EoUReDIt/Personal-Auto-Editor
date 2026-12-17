// Package parity checks the Go port against answers recorded from the
// TypeScript code (scripts/record-go-parity.ts). Re-record after changing
// either side; a mismatch means the two versions no longer behave the same.
package parity

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/aiparse"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/limits"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/personas"
)

type recorded struct {
	Parser []struct {
		Input  string          `json:"input"`
		Output json.RawMessage `json:"output"`
	} `json:"parser"`
	Personas []struct {
		Input struct {
			PersonaPrompt string `json:"personaPrompt"`
			PersonaName   string `json:"personaName"`
		} `json:"input"`
		Output string `json:"output"`
	} `json:"personas"`
	Gates []struct {
		Size     float64        `json:"size"`
		TestMode bool           `json:"testMode"`
		Output   map[string]any `json:"output"`
	} `json:"gates"`
}

func load(t *testing.T) recorded {
	t.Helper()
	data, err := os.ReadFile("testdata/typescript-answers.json")
	if err != nil {
		t.Fatal(err)
	}
	var r recorded
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// sameJSON compares two values as plain JSON, ignoring key order.
func sameJSON(t *testing.T, got any, want json.RawMessage) bool {
	t.Helper()
	gotData, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var a, b any
	_ = json.Unmarshal(gotData, &a)
	_ = json.Unmarshal(want, &b)
	return reflect.DeepEqual(a, b)
}

func TestParserMatchesTypeScript(t *testing.T) {
	ids := []any{"c1", "c2", "c3"}
	for i, c := range load(t).Parser {
		got := aiparse.Parse(c.Input, ids, "Highlight Moment")
		if !sameJSON(t, got, c.Output) {
			gotData, _ := json.Marshal(got)
			t.Errorf("case %d differs\n go: %s\n ts: %s", i, gotData, c.Output)
		}
	}
}

func TestPersonaInstructionMatchesTypeScript(t *testing.T) {
	for i, c := range load(t).Personas {
		got := personas.BuildDirectorSystemInstruction(c.Input.PersonaPrompt, c.Input.PersonaName)
		if got != c.Output {
			t.Errorf("case %d differs\n go: %q\n ts: %q", i, got, c.Output)
		}
	}
}

func TestSizeGateMatchesTypeScript(t *testing.T) {
	for _, c := range load(t).Gates {
		g := limits.EvaluateFileSize(c.Size, c.TestMode)
		got := map[string]any{
			"allowed": g.Allowed, "reason": g.Reason, "fileSizeGb": g.FileSizeGB,
			"activeCapGb": g.ActiveCapGB, "fullCapGb": g.FullCapGB,
			"canUnlockByDisablingTestMode": g.CanUnlockByDisablingTestMode, "message": g.Message,
		}
		want, _ := json.Marshal(c.Output)
		if !sameJSON(t, got, want) {
			t.Errorf("size %v testMode %v differs\n go: %v\n ts: %v", c.Size, c.TestMode, got, c.Output)
		}
	}
}
