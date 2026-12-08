//go:build !embedspa

package webassets

import (
	"io/fs"
	"os"
)

// defaultWebDir is where the SPA build lands when the configuration
// points nowhere: web/dist inside the flowdoc-app module, which is
// where the stack runs the server from and where `npm run app:build`
// writes the Vite output.
const defaultWebDir = "web/dist"

// FS returns the filesystem the SPA handler serves in the default
// build: the Vite output directory at webDir, or web/dist relative to
// the working directory when webDir is empty (the flowdoc-app module
// directory when the stack runs the server).
//
// The directory is deliberately not required to exist: in dev, Vite
// serves the SPA itself and the BFF never needs the build, and a
// missing build answers 503 with the build hint per request — far
// better than refusing to boot the API and the login flow behind it.
func FS(webDir string) (fs.FS, error) {
	if webDir == "" {
		webDir = defaultWebDir
	}
	return os.DirFS(webDir), nil
}
