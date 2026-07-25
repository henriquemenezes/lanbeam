// Package signal implements the in-RAM signaling relay: peer presence over
// Server-Sent Events and opaque message relay between peers. It never
// inspects or stores payload content beyond the buffered channel of the
// recipient; everything vanishes when connections close.
package signal

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sync"
)

// maxSignalBytes bounds a single relayed payload (SDP offers with many ICE
// candidates stay well under this).
const maxSignalBytes = 64 * 1024

// eventBuffer is how many pending events a slow peer may queue before it is
// considered dead and disconnected.
const eventBuffer = 32

// Event is one SSE message destined for a peer.
type Event struct {
	Type string          // SSE event name
	Data json.RawMessage // JSON payload
}

// PeerInfo is the public view of a peer, shared with other peers.
type PeerInfo struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Device string `json:"device"` // phone | tablet | desktop
	Label  string `json:"label"`  // e.g. "Chrome · Android"
}

type peer struct {
	info   PeerInfo
	token  string
	events chan Event
	closed chan struct{} // signals the SSE handler to return
}

// Hub tracks connected peers and relays messages between them.
// All state is in memory; there is intentionally no persistence.
type Hub struct {
	mu      sync.Mutex
	peers   map[string]*peer
	byToken map[string]*peer
}

func NewHub() *Hub {
	return &Hub{
		peers:   make(map[string]*peer),
		byToken: make(map[string]*peer),
	}
}

var (
	ErrUnknownPeer = errors.New("unknown peer")
	ErrBadToken    = errors.New("invalid token")
	ErrTooLarge    = errors.New("payload too large")
)

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	return hex.EncodeToString(b)
}

func mustJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err) // marshaling our own structs cannot fail
	}
	return b
}

// Join registers a new peer, announces it to everyone else, and returns the
// peer handle. The caller owns draining Events() until Leave is called.
func (h *Hub) Join(userAgent string) *Peer {
	p := &peer{
		info: PeerInfo{
			ID:     randomHex(8),
			Name:   randomName(),
			Device: deviceKind(userAgent),
			Label:  browserLabel(userAgent),
		},
		token:  randomHex(16),
		events: make(chan Event, eventBuffer),
		closed: make(chan struct{}),
	}

	h.mu.Lock()
	others := make([]PeerInfo, 0, len(h.peers))
	for _, o := range h.peers {
		others = append(others, o.info)
	}
	h.peers[p.info.ID] = p
	h.byToken[p.token] = p

	// Welcome the newcomer with its identity and the current roster.
	p.events <- Event{Type: "welcome", Data: mustJSON(map[string]any{
		"you":   p.info,
		"token": p.token,
		"peers": others,
	})}
	// Announce to everyone already connected.
	for _, o := range h.peers {
		if o != p {
			h.send(o, Event{Type: "peer-joined", Data: mustJSON(p.info)})
		}
	}
	h.mu.Unlock()

	return &Peer{hub: h, p: p}
}

// send delivers an event without blocking; peers that cannot keep up are
// disconnected. Caller must hold h.mu.
func (h *Hub) send(to *peer, ev Event) {
	select {
	case to.events <- ev:
	default:
		h.removeLocked(to) // slow/dead consumer
	}
}

// removeLocked drops a peer and notifies the rest. Caller must hold h.mu.
func (h *Hub) removeLocked(p *peer) {
	if _, ok := h.peers[p.info.ID]; !ok {
		return
	}
	delete(h.peers, p.info.ID)
	delete(h.byToken, p.token)
	close(p.closed)
	gone := Event{Type: "peer-left", Data: mustJSON(map[string]string{"id": p.info.ID})}
	for _, o := range h.peers {
		h.send(o, gone)
	}
}

// Relay forwards an opaque payload from the peer identified by token to the
// peer identified by toID. The payload is never inspected.
func (h *Hub) Relay(token, toID string, payload json.RawMessage) error {
	if len(payload) > maxSignalBytes {
		return ErrTooLarge
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	from, ok := h.byToken[token]
	if !ok {
		return ErrBadToken
	}
	to, ok := h.peers[toID]
	if !ok {
		return ErrUnknownPeer
	}
	h.send(to, Event{Type: "signal", Data: mustJSON(map[string]any{
		"from": from.info.ID,
		"data": payload,
	})})
	return nil
}

// Count returns the number of connected peers.
func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.peers)
}

// Peer is the handle held by the SSE HTTP handler for one connected client.
type Peer struct {
	hub *Hub
	p   *peer
}

// Events is the stream to forward to the client as SSE messages.
func (pr *Peer) Events() <-chan Event { return pr.p.events }

// Closed is signalled when the hub evicts this peer (e.g. too slow).
func (pr *Peer) Closed() <-chan struct{} { return pr.p.closed }

// ID returns the public peer id.
func (pr *Peer) ID() string { return pr.p.info.ID }

// Leave removes the peer and notifies others. Safe to call more than once.
func (pr *Peer) Leave() {
	pr.hub.mu.Lock()
	pr.hub.removeLocked(pr.p)
	pr.hub.mu.Unlock()
}
