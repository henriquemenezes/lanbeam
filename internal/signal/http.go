package signal

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

// Handler exposes the signaling API:
//
//	GET  /events  — SSE stream: welcome, peer-joined, peer-left, signal
//	POST /signal  — {token, to, data} relayed opaquely to the target peer
func Handler(hub *Hub) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /events", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Accel-Buffering", "no")

		peer := hub.Join(r.UserAgent())
		defer peer.Leave()

		// Padding comment defeats intermediary buffering of small first writes.
		fmt.Fprintf(w, ": lanbeam\n\n")
		flusher.Flush()

		for {
			select {
			case ev := <-peer.Events():
				fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, ev.Data)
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
		case err != nil:
			http.Error(w, "relay failed", http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	})

	return mux
}
