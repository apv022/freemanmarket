// Command freemanmarket runs one Freeman Market peer: a local web UI on loopback and a
// peer listener for other nodes. All state lives in the data directory.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/apv022/freemanmarket/internal/market"
	"github.com/apv022/freemanmarket/web"
)

var version = "0.1.0"

func main() {
	home, _ := os.UserHomeDir()
	data := flag.String("data", filepath.Join(home, ".local", "share", "freemanmarket"), "data directory (keys, listings, messages)")
	orders := flag.String("sol-orders", "", "opt in to private order replication with this Sol Anchor device ID")
	sol := flag.String("sol-connection", "", "private Sol external app connection JSON file")
	shop := flag.String("shop", "", "optional dedicated guest listener on loopback, e.g. 127.0.0.1:7422")
	ui := flag.String("ui", "127.0.0.1:7420", "local UI address (loopback only)")
	p2p := flag.String("p2p", "127.0.0.1:7421", "peer listener address; use 0.0.0.0:7421 to accept peers from your LAN")
	adv := flag.String("advertise", "", "peer endpoint to publish, e.g. http://192.168.1.20:7421 (default: http://<p2p>)")
	name := flag.String("name", "", "display name for a new profile")
	interval := flag.Duration("sync", 5*time.Second, "how often to pull from peers")
	showVersion := flag.Bool("version", false, "print the version")
	var connect []string
	flag.Func("connect", "invite code (fm1:...) of a peer to connect to at start; repeatable", func(v string) error {
		connect = append(connect, v)
		return nil
	})
	flag.Parse()
	if *showVersion {
		fmt.Println("freemanmarket", version)
		return
	}
	n, err := market.NewNode(market.Config{SolOrders: *orders, SolConnection: *sol, ShopAddr: *shop, DataDir: *data, UIAddr: *ui, P2PAddr: *p2p, Advertise: *adv, Name: *name, SyncInterval: *interval})
	if err != nil {
		log.Fatal(err)
	}
	if err := n.Start(web.Index, web.Static()); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("Freeman Market %s\n  UI:      %s\n  peers:   %s\n  key:     %s\n  invite:  %s\n  data:    %s\n", version, n.UIURL, n.P2PURL, n.Pub(), n.Invite(), *data)
	if n.ShopURL != "" {
		fmt.Println("  Shop:", n.ShopURL)
	}
	for _, inv := range connect {
		go func(inv string) { // the other peer may still be starting, so keep trying for a minute
			for i := 0; i < 30; i++ {
				err := n.AddPeer(inv)
				if err == nil {
					fmt.Println("  connected to", inv)
					return
				}
				if i == 29 {
					log.Printf("could not connect to %s: %v", inv, err)
				}
				time.Sleep(2 * time.Second)
			}
		}(inv)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
	n.Stop()
}
