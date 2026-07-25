package signal

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"
)

// Options tunes the HTTP layer; zero values pick production defaults.
type Options struct {
	PingInterval    time.Duration // SSE keep-alive comment period (default 20s)
	MaxStreamsPerIP int           // concurrent /events streams per client IP (default 8)
}

// Handler exposes the signaling API with default options:
//
//	GET  /events   — SSE stream: welcome, peer-joined, peer-left, signal
//	POST /signal   — {token, to, data} relayed opaquely to the target peer
//	GET  /healthz  — JSON liveness: peer count, relay count, uptime
func Handler(hub *Hub) http.Handler {
	return HandlerWithOptions(hub, Options{})
}

func HandlerWithOptions(hub *Hub, opts Options) http.Handler {
	if opts.PingInterval <= 0 {
		opts.PingInterval = 20 * time.Second
	}
	if opts.MaxStreamsPerIP <= 0 {
		opts.MaxStreamsPerIP = 8
	}
	start := time.Now()

	// Concurrent SSE streams per remote IP; a LAN peer opening streams in a
	// loop gets 429s instead of exhausting the hub.
	var (
		ipMu      sync.Mutex
		ipStreams = make(map[string]int)
	)
	acquireStream := func(remoteAddr string) (release func(), ok bool) {
		ip, _, err := net.SplitHostPort(remoteAddr)
		if err != nil {
			ip = remoteAddr
		}
		ipMu.Lock()
		defer ipMu.Unlock()
		if ipStreams[ip] >= opts.MaxStreamsPerIP {
			return nil, false
		}
		ipStreams[ip]++
		return func() {
			ipMu.Lock()
			defer ipMu.Unlock()
			if ipStreams[ip]--; ipStreams[ip] <= 0 {
				delete(ipStreams, ip)
			}
		}, true
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /events", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}
		release, ok := acquireStream(r.RemoteAddr)
		if !ok {
			http.Error(w, "too many connections", http.StatusTooManyRequests)
			return
		}
		defer release()

		peer, err := hub.Join(r.UserAgent(), r.URL.Query().Get("resume"))
		if errors.Is(err, ErrTooManyPeers) {
			http.Error(w, "server full", http.StatusServiceUnavailable)
			return
		}
		defer peer.Detach()

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Accel-Buffering", "no")

		// Padding comment defeats intermediary buffering of small first writes.
		fmt.Fprintf(w, ": lanbeam\n\n")
		flusher.Flush()

		// Keep-alive pings stop proxies and mobile radios from reaping an
		// idle stream; the client ignores SSE comments.
		ping := time.NewTicker(opts.PingInterval)
		defer ping.Stop()

		for {
			select {
			case ev := <-peer.Events():
				fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, ev.Data)
				flusher.Flush()
			case <-ping.C:
				fmt.Fprintf(w, ": ping\n\n")
				flusher.Flush()
			case <-peer.Closed():
				return
			case <-r.Context().Done():
				return
			}
		}
	})

	mux.HandleFunc("POST /signal", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Token string          `json:"token"`
			To    string          `json:"to"`
			Data  json.RawMessage `json:"data"`
		}
		body := http.MaxBytesReader(w, r.Body, maxSignalBytes+1024)
		if err := json.NewDecoder(body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		switch err := hub.Relay(req.Token, req.To, req.Data); {
		case errors.Is(err, ErrBadToken):
			http.Error(w, "invalid token", http.StatusUnauthorized)
		case errors.Is(err, ErrUnknownPeer):
			http.Error(w, "peer gone", http.StatusNotFound)
		case errors.Is(err, ErrTooLarge):
			http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
		case errors.Is(err, ErrRateLimited):
			http.Error(w, "slow down", http.StatusTooManyRequests)
		case err != nil:
			http.Error(w, "relay failed", http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	})

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"peers":         hub.Count(),
			"relays":        hub.RelayCount(),
			"uptimeSeconds": int64(time.Since(start).Seconds()),
		})
	})

	return mux
}
