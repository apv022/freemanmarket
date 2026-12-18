package market

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"time"
)

// Start opens both listeners and the background sync loop.
func (n *Node) Start(index func(token string) []byte, static http.Handler) error {
	uiLn, err := net.Listen("tcp", n.cfg.UIAddr)
	if err != nil {
		return fmt.Errorf("UI listener: %w", err)
	}
	if ip := uiLn.Addr().(*net.TCPAddr).IP; !ip.IsLoopback() {
		uiLn.Close()
		return errors.New("the UI and local API listen on loopback only (127.0.0.1)")
	}
	p2pLn, err := net.Listen("tcp", n.cfg.P2PAddr)
	if err != nil {
		uiLn.Close()
		return fmt.Errorf("peer listener: %w", err)
	}
	n.UIURL = "http://" + uiLn.Addr().String()
	n.P2PURL = n.cfg.Advertise
	if n.P2PURL == "" {
		n.P2PURL = "http://" + p2pLn.Addr().String()
	}
	if err := checkEndpoint(n.P2PURL); err != nil {
		return err
	}
	if err := n.ensureProfile(); err != nil {
		return err
	}
	n.ctx, n.cancel = context.WithCancel(context.Background())
	ui := &http.Server{Handler: n.apiMux(index, static), ReadHeaderTimeout: 10 * time.Second}
	p2p := &http.Server{Handler: n.p2pMux(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 60 * time.Second}
	n.srv = []*http.Server{ui, p2p}
	go ui.Serve(uiLn)
	go p2p.Serve(p2pLn)
	n.wg.Add(1)
	go n.loop()
	return nil
}

// Stop shuts down cleanly; state is already on disk after every change.
func (n *Node) Stop() {
	if n.cancel != nil {
		n.cancel()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, s := range n.srv {
		s.Shutdown(ctx)
	}
	n.wg.Wait()
}
