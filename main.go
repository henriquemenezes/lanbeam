// LanBeam — zero-install, LAN-only P2P text & file sharing.
//
// This binary serves the static web app and relays WebRTC signaling between
// browsers on the local network. All content travels peer-to-peer over an
// end-to-end encrypted data channel; the relay only ever holds opaque
// signaling blobs in RAM.
package main

import (
	"context"
	"crypto/tls"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	sig "github.com/henriquemenezes/lanbeam/internal/signal"
)

//go:embed web
var webFS embed.FS

// version is overridden at build time via -ldflags="-X main.version=...".
var version = "dev"

func main() {
	addr := flag.String("addr", ":8443", "HTTPS listen address")
	httpAddr := flag.String("http", "", "optional plain-HTTP listen address (e.g. 127.0.0.1:8080); note that browsers only treat http://localhost as a secure context")
	verbose := flag.Bool("v", false, "log peer joins/leaves and relay activity")
	flag.Parse()

	staticFS, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}

	hub := sig.NewHub()
	if *verbose {
		hub.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	mux := http.NewServeMux()
	mux.Handle("/", noStore(http.FileServerFS(staticFS)))
	sig.Register(mux, hub, sig.Options{})
	mux.HandleFunc("GET /addrs", addrsHandler(*addr))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	baseCtx := func(net.Listener) context.Context { return ctx }
	handler := securityHeaders(mux)

	server := &http.Server{
		Addr:              *addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       baseCtx,
	}

	ips := sig.LANAddresses()
	cert, err := sig.SelfSignedCert(ips)
	if err != nil {
		log.Fatalf("generating TLS certificate: %v", err)
	}
	server.TLSConfig = &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}

	printBanner(*addr, *httpAddr, ips)

	errCh := make(chan error, 2)
	var httpSrv *http.Server
	if *httpAddr != "" {
		httpSrv = &http.Server{
			Addr:              *httpAddr,
			Handler:           handler,
			ReadHeaderTimeout: 10 * time.Second,
			BaseContext:       baseCtx,
		}
		go func() {
			if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errCh <- fmt.Errorf("http listener: %w", err)
			}
		}()
	}

	go func() {
		if err := server.ListenAndServeTLS("", ""); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("https listener: %w", err)
		}
	}()

	select {
	case err := <-errCh:
		log.Fatal(err)
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
		if httpSrv != nil {
			_ = httpSrv.Shutdown(shutdownCtx)
		}
	}
}

// addrsHandler lists the HTTPS URLs other LAN devices can reach, so the UI
// can render an onboarding QR code locally (never via an external service).
func addrsHandler(addr string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		urls := []string{}
		if host, port, err := net.SplitHostPort(addr); err == nil && port != "0" {
			if host != "" && host != "0.0.0.0" && host != "::" {
				urls = append(urls, "https://"+net.JoinHostPort(host, port))
			} else {
				for _, ip := range sig.LANAddresses() {
					urls = append(urls, "https://"+net.JoinHostPort(ip.String(), port))
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"urls": urls})
	}
}

// securityHeaders sets a strict CSP: everything is same-origin, no external
// fetches, inline scripts disallowed. connect-src covers SSE/fetch; WebRTC
// itself is not governed by CSP.
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

// noStore keeps browsers from caching the app shell, so users always run the
// version served by the binary in front of them.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func printBanner(addr, httpAddr string, ips []net.IP) {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		port = "8443"
	}
	fmt.Fprintln(os.Stderr, "")
	fmt.Fprintf(os.Stderr, "  ⚡ LanBeam (%s) — LAN-only encrypted sharing\n", version)
	fmt.Fprintln(os.Stderr, "")
	fmt.Fprintln(os.Stderr, "  Open on every device (same Wi-Fi/network):")
	for _, ip := range ips {
		fmt.Fprintf(os.Stderr, "    https://%s:%s\n", ip, port)
	}
	fmt.Fprintf(os.Stderr, "    https://localhost:%s  (this machine)\n", port)
	if httpAddr != "" {
		fmt.Fprintf(os.Stderr, "    http://%s  (dev only)\n", httpAddr)
	}
	fmt.Fprintln(os.Stderr, "")
	fmt.Fprintln(os.Stderr, "  The certificate is self-signed and generated fresh each run —")
	fmt.Fprintln(os.Stderr, "  accept the one-time browser warning on each device.")
	fmt.Fprintln(os.Stderr, "")
}
