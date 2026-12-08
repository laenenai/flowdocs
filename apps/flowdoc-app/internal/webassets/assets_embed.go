//go:build embedspa

package webassets

import (
	"embed"
	"fmt"
	"io/fs"
)

// dist holds the SPA build at compile time: the Vite output copied
// into internal/webassets/dist before `go build -tags embedspa`. The
// all: prefix includes the dot- and underscore-prefixed files Vite may
// emit alongside the hashed bundles.
//
//go:embed all:dist
var dist embed.FS

// FS returns the embedded SPA build. webDir is ignored — the files are
// already in the binary — so one wiring serves both build modes.
func FS(_ string) (fs.FS, error) {
	build, err := fs.Sub(dist, "dist")
	if err != nil {
		return nil, fmt.Errorf("webassets: open embedded dist: %w", err)
	}
	return build, nil
}
