package jsx

import "testing"

func TestToFixedMatchesJavaScript(t *testing.T) {
	cases := []struct {
		in   float64
		want float64
	}{
		{0.125, 0.13}, // JS rounds this tie up; Go's own formatting gives 0.12
		{12.345, 12.35},
		{1.005, 1}, // 1.005 is stored a little below, so it rounds down in JS too
		{-0.125, -0.13},
		{28, 28},
		{0.5368709120, 0.54},
	}
	for _, c := range cases {
		if got := ToFixed(c.in, 2); got != c.want {
			t.Errorf("ToFixed(%v) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestUTF16Length(t *testing.T) {
	if Len("😀a") != 3 {
		t.Fatalf("emoji should count as two units")
	}
	if Slice("ab😀cd", 3) == "ab😀" {
		t.Fatalf("slice must cut inside the pair like JS does")
	}
}
