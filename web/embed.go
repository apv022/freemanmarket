// Package web holds the embedded vanilla UI.
package web

import (
	"bytes"
	"embed"
	"io/fs"
	"net/http"
)

//go:embed shop.html shop.js shell.js shop.css index.html app.js style.css logo.svg favicon.svg
var files embed.FS

// Index returns the page with the per-run API token filled in.
func Index(token string) []byte {
	b, _ := files.ReadFile("index.html")
	return bytes.ReplaceAll(b, []byte("{{TOKEN}}"), []byte(token))
}

// Static serves /static/*.
func Static() http.Handler {
	sub, _ := fs.Sub(files, ".")
	return http.StripPrefix("/static/", http.FileServer(http.FS(sub)))
}
