// Package limits is the Go version of the server-side parts of
// src/config/featureLimits.ts: Test Mode and Full Mode caps and the file size gate.
package limits

import (
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/jsx"
)

const (
	BytesPerGB    = 1024 * 1024 * 1024
	TestModeCapGB = 1
	FullModeCapGB = 50

	TestModeMaxBytes = TestModeCapGB * BytesPerGB
	FullModeMaxBytes = FullModeCapGB * BytesPerGB
)

// Limits holds what a mode allows. Only the fields the server reads are kept.
type Limits struct {
	IsTestMode             bool
	ModeLabel              string
	MaxFileSizeBytes       float64
	MaxFileSizeGB          float64
	MaxFileSizeLabel       string
	MaxCandidatesToAnalyze int
	AllowLocalAIBridge     bool
}

// For returns the limits of Test Mode (true) or Full Mode (false).
func For(testMode bool) Limits {
	if testMode {
		return Limits{true, "Test Mode", TestModeMaxBytes, TestModeCapGB, "1 GB", 5, false}
	}
	return Limits{false, "Full Mode", FullModeMaxBytes, FullModeCapGB, "50 GB", 25, true}
}

// Gate is the result of checking a file's size against the active mode.
type Gate struct {
	Allowed                      bool
	Reason                       string
	FileSizeGB                   float64
	ActiveCapGB                  float64
	FullCapGB                    float64
	CanUnlockByDisablingTestMode bool
	Message                      string
}

// EvaluateFileSize mirrors evaluateFileSizeGate, messages included.
func EvaluateFileSize(sizeBytes float64, testMode bool) Gate {
	l := For(testMode)
	gb := jsx.ToFixed(sizeBytes/BytesPerGB, 2)
	gbText := jsx.NumberString(gb)

	switch {
	case sizeBytes <= 0:
		return Gate{false, "empty_file", 0, l.MaxFileSizeGB, FullModeCapGB, false,
			"File size must be greater than 0 bytes."}
	case sizeBytes <= l.MaxFileSizeBytes:
		return Gate{true, "ok", gb, l.MaxFileSizeGB, FullModeCapGB, false,
			"Within " + l.ModeLabel + " streaming limit (" + gbText + " GB / " + l.MaxFileSizeLabel + ")."}
	case testMode && sizeBytes <= FullModeMaxBytes:
		return Gate{false, "exceeds_test_mode_unlockable", gb, TestModeCapGB, FullModeCapGB, true,
			"This file is " + gbText + " GB, which exceeds the 1 GB Test Mode limit. Disable Test Mode to unlock 50 GB streaming support and full features."}
	default:
		return Gate{false, "exceeds_full_mode_cap", gb, l.MaxFileSizeGB, FullModeCapGB, false,
			"This file is " + gbText + " GB, which exceeds the 50 GB Full Mode browser cap. Trim the source or use the Localhost AMD native engine."}
	}
}
