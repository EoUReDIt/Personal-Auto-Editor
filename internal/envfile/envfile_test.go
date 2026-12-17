package envfile

import "testing"

func TestParseLine(t *testing.T) {
	cases := map[string][2]string{
		`GEMINI_API_KEY="abc"`:        {"GEMINI_API_KEY", "abc"},
		`HOST=127.0.0.1 # local only`: {"HOST", "127.0.0.1"},
		`export PORT=3000`:            {"PORT", "3000"},
		`ALLOWED_HOSTS=""`:            {"ALLOWED_HOSTS", ""},
		`MSG='a # b'`:                 {"MSG", "a # b"},
	}
	for line, want := range cases {
		k, v, ok := parseLine(line)
		if !ok || k != want[0] || v != want[1] {
			t.Errorf("%q -> %q=%q (%v), want %q=%q", line, k, v, ok, want[0], want[1])
		}
	}
	if _, _, ok := parseLine("# comment"); ok {
		t.Error("comment should be skipped")
	}
}
