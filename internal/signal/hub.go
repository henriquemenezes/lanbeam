// Package signal implements the in-RAM signaling relay: peer presence over
// Server-Sent Events and opaque message relay between peers. It never
// inspects or stores payload content beyond the buffered channel of the
// recipient; everything vanishes when connections close.
package signal

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// maxSignalBytes bounds a single relayed payload (SDP offers with many ICE
// candidates stay well under this).
const maxSignalBytes = 64 * 1024

// eventBuffer is how many pending events a slow peer may queue before it is
// considered dead and disconnected.
const eventBuffer = 32

// minResumeKeyLen / maxResumeKeyLen bound the client-chosen resume key;
// keys outside this range are treated as absent rather than stored so short
// predictable values cannot collide or hijack another peer's session.
const (
	minResumeKeyLen = 8
	maxResumeKeyLen = 64
)

// Defaults for the Hub tunables; tests shrink them for speed.
const (
	defaultMaxPeers    = 64
	defaultGracePeriod = 15 * time.Second
	defaultRelayRate   = 25.0 // sustained relayed signals per second, per peer
	defaultRelayBurst  = 50.0
)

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
	info      PeerInfo
	token     string
	resumeKey string

	attachGen   int       // bumps on every (re)attach; guards stale detaches
	detached    bool      // true while inside the reconnect grace window
	detachedAt  time.Time // when the peer entered the grace window
	detachTimer *time.Timer

	events chan Event    // outbound queue of the current attachment
	closed chan struct{} // closed to stop the current attachment's handler

	relayAllowance float64 // token bucket for Relay
	relayLast      time.Time
}

// Hub tracks connected peers and relays messages between them.
// All state is in memory; there is intentionally no persistence.
type Hub struct {
	mu       sync.Mutex
	peers    map[string]*peer
	byToken  map[string]*peer
	byResume map[string]*peer
	relays   int64 // total relayed signals, exposed on /healthz

	// Tunables; fixed after NewHub unless a test adjusts them before use.
	MaxPeers   int
	Grace      time.Duration
	RelayRate  float64
	RelayBurst float64
	Logger     *slog.Logger // nil disables logging
}

func NewHub() *Hub {
	return &Hub{
		peers:      make(map[string]*peer),
		byToken:    make(map[string]*peer),
		byResume:   make(map[string]*peer),
		MaxPeers:   defaultMaxPeers,
		Grace:      defaultGracePeriod,
		RelayRate:  defaultRelayRate,
		RelayBurst: defaultRelayBurst,
	}
}

var (
	ErrUnknownPeer  = errors.New("unknown peer")
	ErrBadToken     = errors.New("invalid token")
	ErrTooLarge     = errors.New("payload too large")
	ErrTooManyPeers = errors.New("too many peers")
	ErrRateLimited  = errors.New("rate limited")
	ErrBadName      = errors.New("invalid name")
	ErrNameTaken    = errors.New("name already in use")
	ErrBadPayload   = errors.New("invalid payload")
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

func (h *Hub) log(msg string, args ...any) {
	if h.Logger != nil {
		h.Logger.Info(msg, args...)
	}
}

// Join registers a peer and returns its handle; the caller owns draining
// Events() until Detach or Leave is called. When resumeKey matches a peer
// inside its reconnect grace window, the same identity (ID and token) is
// re-attached instead of minting a new one, and no join/leave events are
// broadcast — the client only receives a fresh welcome with the current
// roster. Returns ErrTooManyPeers when the hub is at capacity.
func (h *Hub) Join(userAgent, resumeKey string) (*Peer, error) {
	if len(resumeKey) < minResumeKeyLen || len(resumeKey) > maxResumeKeyLen {
		resumeKey = ""
	}
	h.mu.Lock()
	defer h.mu.Unlock()

	if resumeKey != "" {
		if p, ok := h.byResume[resumeKey]; ok {
			h.log("peer resumed", "id", p.info.ID, "name", p.info.Name)
			return h.attachLocked(p), nil
		}
	}

	if len(h.peers) >= h.MaxPeers {
		// Evict the oldest detached peer still waiting in its grace window
		// before refusing a live connection, so churn from disconnected
		// streams cannot exhaust hub capacity.
		if !h.evictOldestDetachedLocked() {
			return nil, ErrTooManyPeers
		}
	}

	p := &peer{
		info: PeerInfo{
			ID:     randomHex(8),
			Name:   h.freshNameLocked(),
			Device: deviceKind(userAgent),
			Label:  browserLabel(userAgent),
		},
		token:          randomHex(16),
		resumeKey:      resumeKey,
		relayAllowance: h.RelayBurst,
		relayLast:      time.Now(),
	}
	h.peers[p.info.ID] = p
	h.byToken[p.token] = p
	if resumeKey != "" {
		h.byResume[resumeKey] = p
	}

	handle := h.attachLocked(p)
	// Announce to everyone already connected.
	for _, o := range h.peers {
		if o != p {
			h.send(o, Event{Type: "peer-joined", Data: mustJSON(p.info)})
		}
	}
	h.log("peer joined", "id", p.info.ID, "name", p.info.Name, "peers", len(h.peers))
	return handle, nil
}

// Rename changes the display name of the peer identified by token and
// announces it to everyone else. Names are unique network-wide (case
// insensitively) so a peer card always identifies one device unambiguously —
// that is the whole point of letting people name their devices. Re-asserting
// the name one already holds succeeds, which keeps the client's "restore my
// preferred name" call idempotent across reconnects. Returns ErrBadName for
// an unusable name and ErrNameTaken when another peer holds it.
func (h *Hub) Rename(token, name string) (PeerInfo, error) {
	clean, ok := normalizeName(name)
	if !ok {
		return PeerInfo{}, ErrBadName
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok := h.byToken[token]
	if !ok {
		return PeerInfo{}, ErrBadToken
	}
	if !h.allowActionLocked(p) {
		return PeerInfo{}, ErrRateLimited
	}
	if !h.nameFreeLocked(clean, p) {
		return PeerInfo{}, ErrNameTaken
	}
	if p.info.Name == clean {
		return p.info, nil // no-op; don't spam the network with an event
	}
	h.log("peer renamed", "id", p.info.ID, "from", p.info.Name, "to", clean)
	p.info.Name = clean
	renamed := Event{Type: "peer-renamed", Data: mustJSON(map[string]string{
		"id": p.info.ID, "name": clean,
	})}
	for _, o := range h.peers {
		if o != p {
			h.send(o, renamed)
		}
	}
	return p.info, nil
}

// nameFreeLocked reports whether name is available, ignoring the peer that
// already holds it (so a rename that only changes case is allowed). Matching
// is case insensitive: "office laptop" and "Office Laptop" are the same
// device to a human reading the radar. Caller must hold h.mu.
func (h *Hub) nameFreeLocked(name string, except *peer) bool {
	for _, p := range h.peers {
		if p != except && strings.EqualFold(p.info.Name, name) {
			return false
		}
	}
	return true
}

// freshNameLocked draws a random name that no connected peer is using. The
// pool is far larger than MaxPeers, so the retry loop practically always
// succeeds on the first draw; the numbered fallback only exists so a full
// hub can never spin forever. Caller must hold h.mu.
func (h *Hub) freshNameLocked() string {
	name := randomName()
	for i := 0; i < 8 && !h.nameFreeLocked(name, nil); i++ {
		name = randomName()
	}
	if h.nameFreeLocked(name, nil) {
		return name
	}
	for i := 2; ; i++ {
		if numbered := fmt.Sprintf("%s %d", name, i); h.nameFreeLocked(numbered, nil) {
			return numbered
		}
	}
}

// attachLocked binds a peer to a new SSE attachment: cancels any pending
// grace timer, kicks a still-connected previous handler for the same key,
// replaces the event queue, and welcomes the attachment with the current
// roster. Caller must hold h.mu.
func (h *Hub) attachLocked(p *peer) *Peer {
	if p.detachTimer != nil {
		p.detachTimer.Stop()
		p.detachTimer = nil
	}
	if !p.detached && p.closed != nil {
		close(p.closed) // take over from a zombie handler using the same key
	}
	p.detached = false
	p.attachGen++
	p.events = make(chan Event, eventBuffer)
	p.closed = make(chan struct{})

	others := make([]PeerInfo, 0, len(h.peers))
	for _, o := range h.peers {
		if o != p {
			others = append(others, o.info)
		}
	}
	p.events <- Event{Type: "welcome", Data: mustJSON(map[string]any{
		"you":   p.info,
		"token": p.token,
		"peers": others,
	})}
	return &Peer{hub: h, p: p, gen: p.attachGen, events: p.events, closed: p.closed}
}

// send delivers an event without blocking; peers that cannot keep up are
// disconnected. Events for detached peers are dropped — a resumed client is
// resynced by the fresh welcome instead of stale deltas. Caller must hold h.mu.
func (h *Hub) send(to *peer, ev Event) {
	if to.detached {
		return
	}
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
	if p.resumeKey != "" {
		delete(h.byResume, p.resumeKey)
	}
	if p.detachTimer != nil {
		p.detachTimer.Stop()
		p.detachTimer = nil
	}
	if !p.detached && p.closed != nil {
		close(p.closed)
	}
	p.detached = true // no further sends may touch the dead queue
	h.log("peer left", "id", p.info.ID, "name", p.info.Name, "peers", len(h.peers))
	gone := Event{Type: "peer-left", Data: mustJSON(map[string]string{"id": p.info.ID})}
	for _, o := range h.peers {
		h.send(o, gone)
	}
}

// evictOldestDetachedLocked removes the peer that has been sitting detached
// the longest, freeing its slot for an incoming live peer. Caller holds h.mu.
func (h *Hub) evictOldestDetachedLocked() bool {
	var oldest *peer
	for _, p := range h.peers {
		if !p.detached {
			continue
		}
		if oldest == nil || p.detachedAt.Before(oldest.detachedAt) {
			oldest = p
		}
	}
	if oldest == nil {
		return false
	}
	h.removeLocked(oldest)
	return true
}

// Relay forwards an opaque payload from the peer identified by token to the
// peer identified by toID. The payload is never inspected. Each sender is
// throttled by a token bucket (RelayRate/RelayBurst).
func (h *Hub) Relay(token, toID string, payload json.RawMessage) error {
	trimmed := bytes.TrimSpace(payload)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ErrBadPayload
	}
	if len(payload) > maxSignalBytes {
		return ErrTooLarge
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	from, ok := h.byToken[token]
	if !ok {
		return ErrBadToken
	}
	if !h.allowActionLocked(from) {
		return ErrRateLimited
	}
	to, ok := h.peers[toID]
	if !ok {
		return ErrUnknownPeer
	}
	h.relays++
	h.send(to, Event{Type: "signal", Data: mustJSON(map[string]any{
		"from": from.info.ID,
		"data": payload,
	})})
	return nil
}

// allowActionLocked refills the peer's token bucket from wall time and
// consumes one token; no goroutines, deterministic under test. Shared by
// every peer-initiated write (relay, rename). Caller must hold h.mu.
func (h *Hub) allowActionLocked(p *peer) bool {
	now := time.Now()
	p.relayAllowance = min(h.RelayBurst, p.relayAllowance+now.Sub(p.relayLast).Seconds()*h.RelayRate)
	p.relayLast = now
	if p.relayAllowance < 1 {
		return false
	}
	p.relayAllowance--
	return true
}

// Count returns the number of connected peers (including detached ones still
// inside their grace window).
func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.peers)
}

// RelayCount returns the total number of signals relayed since start.
func (h *Hub) RelayCount() int64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.relays
}

// Peer is the handle held by the SSE HTTP handler for one attachment of one
// connected client. Events and Closed are fixed at attach time, so a handler
// that has been superseded by a resume keeps reading its own (now idle)
// channels instead of racing the new attachment.
type Peer struct {
	hub    *Hub
	p      *peer
	gen    int
	events chan Event
	closed chan struct{}
}

// Events is the stream to forward to the client as SSE messages.
func (pr *Peer) Events() <-chan Event { return pr.events }

// Closed is signalled when the hub evicts this peer (e.g. too slow) or a
// newer attachment for the same resume key takes over.
func (pr *Peer) Closed() <-chan struct{} { return pr.closed }

// ID returns the public peer id.
func (pr *Peer) ID() string { return pr.p.info.ID }

// Detach ends this attachment. Peers with a resume key enter a grace window
// in which a reconnecting client can resume the same identity; the peer is
// only removed (and peer-left broadcast) when the window expires. Stale
// detaches — after a resume already took over — are no-ops.
func (pr *Peer) Detach() {
	h := pr.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	p := pr.p
	if p.attachGen != pr.gen || p.detached {
		return // a newer attachment owns this peer or it was already detached
	}
	if _, ok := h.peers[p.info.ID]; !ok {
		return // already removed (evicted or Leave)
	}
	if p.resumeKey == "" {
		h.removeLocked(p) // client cannot resume; no point waiting
		return
	}
	p.detached = true
	p.detachedAt = time.Now()
	h.log("peer detached", "id", p.info.ID, "grace", h.Grace)
	gen := p.attachGen
	p.detachTimer = time.AfterFunc(h.Grace, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if p.attachGen == gen && p.detached {
			h.removeLocked(p)
		}
	})
}

// Leave removes the peer immediately and notifies others. Safe to call more
// than once.
func (pr *Peer) Leave() {
	pr.hub.mu.Lock()
	pr.hub.removeLocked(pr.p)
	pr.hub.mu.Unlock()
}
