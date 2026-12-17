// Personal Auto Editor desktop app: the React screens in a Windows window
// (WebView2), with the old Node server's /api routes answered in Go. The
// routes never open a network port; Wails passes the requests straight in.
package main

import (
	"fmt"
	"log"
	"log/slog"
	"os"
	"path/filepath"
	"runtime/debug"

	"github.com/wailsapp/wails/v3/pkg/application"

	"github.com/EoUReDIt/Personal-Auto-Editor/internal/api"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/applog"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/envfile"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/runlog"
	"github.com/EoUReDIt/Personal-Auto-Editor/internal/webassets"
)

// version is set at build time (scripts/build-desktop.ps1 passes the git
// commit); "dev" means a plain go run.
var version = "dev"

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
	alog, logErr := applog.Open(dir)
	defer alog.Close()
	if logErr != nil {
		log.Printf("could not open %s: %v", alog.Path, logErr)
	}
	alog.StartBanner(version, dir)

	// A crash anywhere in start-up is written to the log and shown on screen,
	// because the built app has no console window to show it in.
	defer func() {
		if r := recover(); r != nil {
			alog.Printf("CRASH: %v\n%s", r, debug.Stack())
			alog.Close()
			applog.Alert("Personal Auto Editor could not start",
				fmt.Sprintf("%v\n\nDetails are in:\n%s", r, alog.Path))
			os.Exit(2)
		}
	}()

	if err := run(dir, alog); err != nil {
		alog.Printf("FAILED: %v", err)
		alog.Close()
		applog.Alert("Personal Auto Editor could not start",
			fmt.Sprintf("%v\n\nDetails are in:\n%s", err, alog.Path))
		os.Exit(1)
	}
	alog.Printf("app closed normally")
}

func run(dir string, alog *applog.Log) error {
	envPath := filepath.Join(dir, ".env")
	if err := envfile.Load(envPath); err != nil {
		alog.Printf("could not read .env (%s): %v", envPath, err)
	} else if _, err := os.Stat(envPath); err == nil {
		alog.Printf(".env loaded from %s", envPath)
	} else {
		alog.Printf("no .env at %s (AI keys can still be entered in the app)", envPath)
	}

	logger := runlog.New(dir)
	server := api.New(logger)

	screens := webassets.NotBuiltHandler()
	if webassets.Built() {
		screens = application.AssetFileServerFS(webassets.FS())
		alog.Printf("screens: built into the .exe")
	} else {
		alog.Printf("screens: NOT built into this .exe; build with scripts/build-desktop.ps1")
	}
	if url := os.Getenv("FRONTEND_DEVSERVER_URL"); url != "" {
		alog.Printf("developer mode: screens from %s", url)
	}

	app := application.New(application.Options{
		Name:        "Personal Auto Editor",
		Description: "Turns long gameplay recordings into highlight cuts.",
		Logger:      alog.Slog(slog.LevelInfo),
		LogLevel:    slog.LevelInfo,
		Assets: application.AssetOptions{
			Handler:    screens,
			Middleware: server.Handler,
		},
		PanicHandler: func(p *application.PanicDetails) {
			alog.Printf("PANIC in app: %v\n%s", p.Error, p.FullStackTrace)
		},
		ErrorHandler: func(err error) {
			alog.Printf("ERROR from app: %v", err)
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
		Details: map[string]any{"data_dir": dir, "version": version, "screens_built": webassets.Built(), "has_server_gemini_key": server.Getenv("GEMINI_API_KEY") != "" && server.Getenv("GEMINI_API_KEY") != "MY_GEMINI_API_KEY"},
	})

	alog.Printf("opening the window")
	if err := app.Run(); err != nil {
		return fmt.Errorf("the app window stopped with an error: %w", err)
	}
	return nil
}
