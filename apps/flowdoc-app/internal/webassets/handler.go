// Package webassets serves the SPA's static build: the files Vite
// writes into the web/dist output directory (or, with the embedspa
// build tag, the same files baked into the binary). The SPA has no
// server-side rendering, so exactly one rule distinguishes it from a
// plain file server: an extensionless path that names no file is a
// client-side route and answers index.html, the app shell that boots
// the client router.
package webassets

import (
	"bytes"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// indexName is the Vite entry point: the app shell every client-side
// route boots from.
const indexName = "index.html"

// reservedPrefixes are the router-owned path families. The SPA handler
// must never answer them with the app shell, even for extensionless
// paths: a /api or /bff path that falls through to this handler means
// no route claimed it, and serving HTML would mask the gap with a 200.
// The router's patterns normally claim these paths first; this guard
// makes the handler safe however it is mounted.
var reservedPrefixes = []string{"/api", "/bff", "/.well-known"}

// NewHandler returns a handler that serves the SPA build in fsys:
//
//   - a path that names a file serves that file (index.html at the
//     root, hashed bundles under assets/);
//   - a path with no file extension that names no file serves
//     index.html — the SPA's client-side routes;
//   - a path with an extension that names no file is a 404, never a
//     fallback, so a missing asset stays visible;
//   - a path equal to or under /api, /bff, or /.well-known is a 404
//     with no fallback at all;
//   - a build with no index.html answers 503 with the command that
//     makes one exist.
//
// A nil fsys behaves like an empty one: every request answers 503.
func NewHandler(fsys fs.FS) http.Handler {
	return spaHandler{fsys: fsys}
}

// spaHandler serves one request at a time and holds no per-request
// state, so a single value serves every request.
type spaHandler struct {
	fsys fs.FS
}

// Compile-time proof that the constructor's answer satisfies the
// interface the router mounts.
var _ http.Handler = spaHandler{}

// ServeHTTP resolves the request path against the build's root: real
// files win, extensionless misses fall back to index.html, and
// everything else answers by the rules in NewHandler.
func (h spaHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.fsys == nil {
		writeBuildHint(w)
		return
	}

	// The path is normalized first: the router already cleans what it
	// mounts, but this handler is safe mounted anywhere — including
	// directly in a test — so ".." and "//" segments are resolved here
	// and can never escape the filesystem (fs.FS names cannot contain
	// ".." to begin with).
	upath := r.URL.Path
	if !strings.HasPrefix(upath, "/") {
		upath = "/" + upath
	}
	upath = path.Clean(upath)

	if isReserved(upath) {
		http.NotFound(w, r)
		return
	}

	name := strings.TrimPrefix(upath, "/")
	if name != "" {
		if info, err := fs.Stat(h.fsys, name); err == nil && !info.IsDir() {
			h.serveFile(w, r, name)
			return
		}
	}
	// The root itself, and any extensionless path that named no file,
	// is a client-side route: the app shell is the answer. A path with
	// an extension that no file backs is a plain 404.
	if name == "" || path.Ext(name) == "" {
		h.serveIndex(w, r)
		return
	}
	http.NotFound(w, r)
}

// serveFile serves one file of the build by name. The only failures
// are a file that vanished between the stat and the open, or cannot
// be read; both answer 404, the honest answer for a file that is not
// there.
func (h spaHandler) serveFile(w http.ResponseWriter, r *http.Request, name string) {
	file, err := h.fsys.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	// ServeContent needs a seeker. os.DirFS and embed.FS files satisfy
	// it; any other fs.FS implementation gets its content buffered,
	// so the handler works with every filesystem, not just the two the
	// BFF ships.
	content, ok := file.(io.ReadSeeker)
	if !ok {
		data, err := io.ReadAll(file)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		content = bytes.NewReader(data)
	}
	http.ServeContent(w, r, name, info.ModTime(), content)
}

// serveIndex serves the app shell. A build without an index.html is no
// build at all, so every failure answers 503 with the command that
// makes one exist — the SPA developer's error, not the visitor's.
func (h spaHandler) serveIndex(w http.ResponseWriter, r *http.Request) {
	file, err := h.fsys.Open(indexName)
	if err != nil {
		writeBuildHint(w)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() {
		writeBuildHint(w)
		return
	}
	content, ok := file.(io.ReadSeeker)
	if !ok {
		data, err := io.ReadAll(file)
		if err != nil {
			writeBuildHint(w)
			return
		}
		content = bytes.NewReader(data)
	}
	http.ServeContent(w, r, indexName, info.ModTime(), content)
}

// writeBuildHint answers the request with the 503 and the message a
// developer needs when no SPA build exists to serve.
func writeBuildHint(w http.ResponseWriter) {
	http.Error(w, "no SPA build to serve; run npm run app:dev for the Vite dev server, or npm run app:build to build the app into web/dist", http.StatusServiceUnavailable)
}

// isReserved reports whether upath is equal to or under one of the
// BFF's own path families. The comparison runs on the cleaned path,
// so "/api/", "/api/../bff", and "/api" are all judged identically.
func isReserved(upath string) bool {
	for _, prefix := range reservedPrefixes {
		if upath == prefix || strings.HasPrefix(upath, prefix+"/") {
			return true
		}
	}
	return false
}
