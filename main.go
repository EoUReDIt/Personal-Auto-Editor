// Personal Auto Editor desktop app: the React screens in a Windows window
// (WebView2), with the old Node server's /api routes answered in Go. The
// routes never open a network port; Wails passes the requests straight in.
package main

import (
	"log"
	"os"
	"path/filepath"

	"github.com/wailsapp/wails/v3/pkg/application"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/api"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/envfile"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/runlog"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/webassets"
)

// dataDir is where .env and run-log.json live: PAE_DATA_DIR if set, else the
// folder holding the .exe, so the app keeps its files with it.
func dataDir() string {
	if dir := os.Getenv("PAE_DATA_DIR"); dir != "" {
		return dir
	}
	exe, err := os.Executable()
	if err != nil {
		wd, _ := os.Getwd()
		return wd
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return filepath.Dir(exe)
}

func main() {
	dir := dataDir()
	if err := envfile.Load(filepath.Join(dir, ".env")); err != nil {
		log.Printf("could not read .env: %v", err)
	}

	logger := runlog.New(dir)
	server := api.New(logger)

	screens := webassets.NotBuiltHandler()
	if webassets.Built() {
		screens = application.AssetFileServerFS(webassets.FS())
	}

	app := application.New(application.Options{
		Name:        "Personal Auto Editor",
		Description: "Turns long gameplay recordings into highlight cuts.",
		Assets: application.AssetOptions{
			Handler:    screens,
			Middleware: server.Handler,
		},
		Mac: application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: true},
	})

	app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:     "Personal Auto Editor",
		Width:     1440,
		Height:    900,
		MinWidth:  1024,
		MinHeight: 680,
		URL:       "/",
	})

	_, _ = logger.Append(runlog.Input{
		Source: "server", Category: "server_start", Level: "info",
		Summary: "Desktop app started (Go).",
		Details: map[string]any{"data_dir": dir, "screens_built": webassets.Built(), "has_server_gemini_key": server.Getenv("GEMINI_API_KEY") != "" && server.Getenv("GEMINI_API_KEY") != "MY_GEMINI_API_KEY"},
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
