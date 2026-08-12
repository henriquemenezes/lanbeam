// LanBeam — zero-install, LAN-only P2P text & file sharing.
//
// This binary serves the static web app and relays WebRTC signaling between
// browsers on the local network. All content travels peer-to-peer over an
// end-to-end encrypted data channel; the relay only ever holds opaque
// signaling blobs in RAM.
package main

import (
	"crypto/tls"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"lanbeam/internal/signal"
)

//go:embed web
var webFS embed.FS

func main() {
	addr := flag.String("addr", ":8443", "HTTPS listen address")
	httpAddr := flag.String("http", "", "optional plain-HTTP listen address (e.g. 127.0.0.1:8080); note that browsers only treat http://localhost as a secure context")
	verbose := flag.Bool("v", false, "log peer joins/leaves and relay activity")
	flag.Parse()

	staticFS, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}

	hub := signal.NewHub()
	if *verbose {
		hub.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	api := signal.Handler(hub)
	mux := http.NewServeMux()
	mux.Handle("/", noStore(http.FileServerFS(staticFS)))
	mux.Handle("/events", api)
	mux.Handle("/signal", api)
	mux.Handle("/name", api)
	mux.Handle("/healthz", api)
	mux.HandleFunc("GET /addrs", addrsHandler(*addr))

	server := &http.Server{
		Addr:              *addr,
		Handler:           securityHeaders(mux),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ips := signal.LANAddresses()
	cert, err := signal.SelfSignedCert(ips)
	if err != nil {
		log.Fatalf("generating TLS certificate: %v", err)
	}
	server.TLSConfig = &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}

	printBanner(*addr, *httpAddr, ips)

	if *httpAddr != "" {
		go func() {
			httpSrv := &http.Server{
				Addr:              *httpAddr,
				Handler:           securityHeaders(mux),
				ReadHeaderTimeout: 10 * time.Second,
			}
			if err := httpSrv.ListenAndServe(); err != http.ErrServerClosed {
				log.Fatalf("http listener: %v", err)
			}
		}()
	}

	if err := server.ListenAndServeTLS("", ""); err != http.ErrServerClosed {
		log.Fatalf("https listener: %v", err)
	}
}

// addrsHandler lists the HTTPS URLs other LAN devices can reach, so the UI
// can render an onboarding QR code locally (never via an external service).
func addrsHandler(addr string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		urls := []string{}
		if _, port, err := net.SplitHostPort(addr); err == nil && port != "0" {
			for _, ip := range signal.LANAddresses() {
				urls = append(urls, fmt.Sprintf("https://%s:%s", ip, port))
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
	fmt.Fprintln(os.Stderr, "  ⚡ LanBeam — LAN-only encrypted sharing")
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
