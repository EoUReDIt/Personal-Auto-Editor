// Package jsx copies the few JavaScript behaviours the old Node server relied
// on (string lengths, toFixed rounding, truthiness), so the Go routes answer
// exactly as server.ts did.
package jsx

import (
	"encoding/json"
	"math"
	"math/big"
	"strconv"
	"strings"
	"unicode/utf16"
)

// Len counts a string the way JavaScript's .length does (UTF-16 code units).
func Len(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// Slice is JavaScript's s.slice(0, n) for n >= 0.
func Slice(s string, n int) string {
	units := utf16.Encode([]rune(s))
	if n >= len(units) {
		return s
	}
	return string(utf16.Decode(units[:n]))
}

// Trim is JavaScript's String.prototype.trim (Go's TrimSpace plus the BOM).
func Trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return r == '\uFEFF' || r == ' ' || r == '\t' || r == '\n' || r == '\r' ||
			r == '\v' || r == '\f' || r == '\u00a0' || r == '\u1680' ||
			(r >= '\u2000' && r <= '\u200a') || r == '\u2028' || r == '\u2029' ||
			r == '\u202f' || r == '\u205f' || r == '\u3000'
	})
}

// ToFixed is Number(x.toFixed(digits)): the exact binary value is rounded to
// the nearest decimal, with ties going away from zero (Go's own formatting
// rounds ties to even, which differs for values like 0.125).
func ToFixed(x float64, digits int) float64 {
	if math.IsNaN(x) || math.IsInf(x, 0) || math.Abs(x) >= 1e21 {
		return x
	}
	neg := x < 0
	if neg {
		x = -x
	}
	scale := new(big.Float).SetPrec(512).SetFloat64(math.Pow10(digits))
	v := new(big.Float).SetPrec(512).SetFloat64(x)
	v.Mul(v, scale)
	whole, _ := v.Int(nil)
	frac := new(big.Float).SetPrec(512).Sub(v, new(big.Float).SetInt(whole))
	if frac.Cmp(big.NewFloat(0.5)) >= 0 {
		whole.Add(whole, big.NewInt(1))
	}
	str := whole.String()
	if digits > 0 {
		for len(str) <= digits {
			str = "0" + str
		}
		str = str[:len(str)-digits] + "." + str[len(str)-digits:]
	}
	out, _ := strconv.ParseFloat(str, 64)
	if neg {
		out = -out
	}
	return out
}

// Round is JavaScript's Math.round (halves go up).
func Round(x float64) float64 {
	return math.Floor(x + 0.5)
}

// NumberString prints a float the way JavaScript's String(n) does for the
// everyday sizes this app uses.
func NumberString(f float64) string {
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// Truthy is JavaScript's Boolean(v) for a decoded JSON value.
func Truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case float64:
		return t != 0 && !math.IsNaN(t)
	case json.Number:
		f, err := t.Float64()
		return err == nil && f != 0
	case string:
		return t != ""
	default:
		return true
	}
}

// NumberOrZero is `Number(v) || 0` for numbers and numeric strings.
func NumberOrZero(v any) float64 {
	switch t := v.(type) {
	case float64:
		if math.IsNaN(t) {
			return 0
		}
		return t
	case bool:
		if t {
			return 1
		}
		return 0
	case string:
		s := Trim(t)
		if s == "" {
			return 0
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) {
			return 0
		}
		return f
	default:
		return 0
	}
}
