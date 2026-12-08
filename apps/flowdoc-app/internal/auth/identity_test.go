package auth

import (
	"fmt"
	"slices"
	"testing"
)

func TestColorForIsDeterministic(t *testing.T) {
	const subject = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"

	first := ColorFor(subject)
	second := ColorFor(subject)
	if first != second {
		t.Errorf("ColorFor is not deterministic: %q then %q", first, second)
	}
	if !slices.Contains(identityColors, first) {
		t.Errorf("ColorFor returned %q, which is not in the palette", first)
	}

	// The empty subject — whatever produced it — still gets a palette
	// color rather than an empty claim.
	if !slices.Contains(identityColors, ColorFor("")) {
		t.Error("ColorFor(\"\") is not in the palette")
	}

	// The palette is actually spread: a run of subjects must hit more
	// than one color, or every user would share one avatar color.
	seen := make(map[string]bool)
	for i := 0; i < 100; i++ {
		seen[ColorFor(fmt.Sprintf("user-%d", i))] = true
	}
	if len(seen) < 2 {
		t.Errorf("100 subjects produced %d distinct colors, want more than one", len(seen))
	}
}

func TestColorForSpreadsThePalette(t *testing.T) {
	// A palette every subject hashes into must be small enough that users
	// visibly share colors only by coincidence, and the assignment must
	// not depend on iteration order anywhere.
	if len(identityColors) < 4 {
		t.Errorf("palette holds %d colors, want at least 4", len(identityColors))
	}
	for _, color := range identityColors {
		if color == "" {
			t.Error("the palette holds an empty color")
		}
	}
}

func TestDisplayName(t *testing.T) {
	cases := []struct {
		name     string
		identity Identity
		want     string
	}{
		{"name wins", Identity{Subject: "s", Name: "Ada", Email: "ada@example.com"}, "Ada"},
		{"name is trimmed", Identity{Subject: "s", Name: "  Ada Lovelace \t", Email: "ada@example.com"}, "Ada Lovelace"},
		{"blank name uses the email local part", Identity{Subject: "s", Name: "   ", Email: "ada@example.com"}, "ada"},
		{"JavaScript-whitespace-only name uses the email local part", Identity{Subject: "s", Name: "\uFEFF", Email: "ada@example.com"}, "ada"},
		{"JavaScript-whitespace-only name and email use the subject", Identity{Subject: "s", Name: "\uFEFF", Email: "\uFEFF"}, "s"},
		{"next line name is preserved", Identity{Subject: "s", Name: "\u0085", Email: "ada@example.com"}, "\u0085"},
		{"missing name uses the email local part", Identity{Subject: "s", Email: "ada@example.com"}, "ada"},
		{"dotted local part survives", Identity{Subject: "s", Email: "ada.lovelace@example.com"}, "ada.lovelace"},
		{"email without an @ falls back to the subject", Identity{Subject: "s", Email: "not-an-email"}, "s"},
		{"empty email falls back to the subject", Identity{Subject: "s"}, "s"},
		{"whitespace everywhere falls back to the subject", Identity{Subject: "s", Name: " ", Email: " "}, "s"},
		{"an empty identity has no display name", Identity{}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := DisplayName(tc.identity); got != tc.want {
				t.Errorf("DisplayName(%+v) = %q, want %q", tc.identity, got, tc.want)
			}
		})
	}
}
