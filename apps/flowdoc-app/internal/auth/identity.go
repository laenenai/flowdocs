package auth

import (
	"hash/fnv"
	"strings"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// identityColors is the palette ColorFor assigns from: eight readable,
// distinguishable hues that work as avatar background colors in the
// editor (the existing components treat a color as any CSS value). The
// palette is deliberately small and fixed, so a subject's color is stable
// across sessions, processes, and releases — the whole point of deriving
// it from the subject instead of rolling dice at session creation.
var identityColors = []string{
	"#0f766e", // teal
	"#2563eb", // blue
	"#7c3aed", // violet
	"#db2777", // pink
	"#dc2626", // red
	"#ea580c", // orange
	"#ca8a04", // yellow
	"#16a34a", // green
}

// ColorFor returns the avatar color for an OIDC subject: a deterministic
// pick from identityColors keyed by the subject. Dex does not hand out
// colors, so the BFF assigns its own; the same subject must always land
// on the same color so a returning user's presence looks stable. FNV-1a
// is enough hash here — the goal is spread, not cryptography, and the
// subject is not secret.
func ColorFor(sub string) string {
	hash := fnv.New32a()
	_, _ = hash.Write([]byte(sub))
	return identityColors[hash.Sum32()%uint32(len(identityColors))]
}

// DisplayName picks the name to show for a verified identity: a trimmed
// non-empty name claim first, else the local part of the email (the part
// before the last "@"), else the subject, which an OIDC ID token always
// carries. The fallback chain means a user without a profile claim still
// gets a human-readable presence label instead of a UUID.
func DisplayName(identity Identity) string {
	if name := token.TrimJavaScript(identity.Name); name != "" {
		return name
	}
	if local := emailLocalPart(identity.Email); local != "" {
		return local
	}
	return identity.Subject
}

// emailLocalPart returns the part of a trimmed email before the last "@",
// or "" when there is no usable local part. Only a non-empty prefix
// counts: an email that is empty or has no "@" is not something to build
// a display name from.
func emailLocalPart(email string) string {
	email = token.TrimJavaScript(email)
	if at := strings.LastIndex(email, "@"); at > 0 {
		return email[:at]
	}
	return ""
}
