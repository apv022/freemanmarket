// Freeman Market as a Sol app. Sol starts it; there is nothing to run by hand.
package main

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/apv022/freemanmarket/sol/host"
	"github.com/apv022/sol/sdk/go/sol"
)

// Version is set by the build.
var Version = "0.0.0"

//go:embed all:web
var web embed.FS

func main() {
	log.SetFlags(0)
	if len(os.Args) > 1 {
		if os.Args[1] == "version" {
			fmt.Println(Version)
			return
		}
		log.Fatal("Freeman Market runs inside Sol. Install it with: sol app install <this folder>")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	api, err := sol.FromEnv()
	if err != nil {
		log.Fatal(err)
	}
	app, err := fs.Sub(web, "web")
	if err != nil {
		log.Fatal(err)
	}
	h, err := host.New(ctx, api, app, Version, os.Getenv("SOL_APP_DATA"))
	if err != nil {
		log.Fatal(err)
	}
	if err := sol.Serve(ctx, api, h); err != nil {
		log.Fatal(err)
	}
}
