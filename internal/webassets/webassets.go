// Package webassets holds the built screens (Vite's output) inside the .exe.
// scripts/build-desktop.ps1 builds them into dist/ before compiling; when they
// are missing, a short page says how to build them.
package webassets

import (
	"embed"
	"io/fs"
	"net/http"
)

//go:embed all:dist
var files embed.FS

// FS returns the built screens, rooted at dist/.
func FS() fs.FS {
	sub, err := fs.Sub(files, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}

// Built reports whether the screens were built into this .exe.
func Built() bool {
	_, err := fs.Stat(FS(), "index.html")
	return err == nil
}

const notBuiltPage = `<!doctype html><html><head><meta charset="utf-8"><title>Personal Auto Editor</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;max-width:40rem;margin:4rem auto;line-height:1.5}code{background:#222;padding:.1rem .3rem}</style>
</head><body><h1>The screens aren't built into this copy yet</h1>
<p>Run <code>.\scripts\build-desktop.ps1</code> from the project folder. It builds the screens with Vite, then builds this app around them.</p>
</body></html>`

// NotBuiltHandler shows the page above for every request.
func NotBuiltHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(notBuiltPage))
	})
}
