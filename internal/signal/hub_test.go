package signal

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func joinT(t *testing.T, h *Hub, ua string) *Peer {
	t.Helper()
	p, err := h.Join(ua, "")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func drain(t *testing.T, p *Peer, want string) Event {
	t.Helper()
	select {
	case ev := <-p.Events():
		if ev.Type != want {
			t.Fatalf("got event %q, want %q", ev.Type, want)
		}
		return ev
	default:
		t.Fatalf("no pending event, want %q", want)
		return Event{}
	}
}

func welcomeToken(t *testing.T, ev Event) string {
	t.Helper()
	var w struct {
		Token string     `json:"token"`
		Peers []PeerInfo `json:"peers"`
	}
	if err := json.Unmarshal(ev.Data, &w); err != nil {
		t.Fatal(err)
	}
	return w.Token
}

func TestJoinAnnouncesAndListsPeers(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "Mozilla/5.0 (Windows NT 10.0) Chrome/120")
	evA := drain(t, a, "welcome")

	var wA struct {
		You   PeerInfo   `json:"you"`
		Peers []PeerInfo `json:"peers"`
	}
	if err := json.Unmarshal(evA.Data, &wA); err != nil {
		t.Fatal(err)
	}
	if wA.You.ID == "" || wA.You.Name == "" {
		t.Fatalf("welcome missing identity: %+v", wA.You)
	}
	if len(wA.Peers) != 0 {
		t.Fatalf("first peer should see empty roster, got %d", len(wA.Peers))
	}

	b := joinT(t, h, "Mozilla/5.0 (iPhone) Safari/605")
	evB := drain(t, b, "welcome")
	var wB struct {
		Peers []PeerInfo `json:"peers"`
	}
	if err := json.Unmarshal(evB.Data, &wB); err != nil {
		t.Fatal(err)
	}
	if len(wB.Peers) != 1 || wB.Peers[0].ID != a.ID() {
		t.Fatalf("second peer roster = %+v, want just %s", wB.Peers, a.ID())
	}
	drain(t, a, "peer-joined")

	if h.Count() != 2 {
		t.Fatalf("Count = %d, want 2", h.Count())
	}
}

func TestRelayRequiresValidTokenAndPeer(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "ua-a")
	tokenA := welcomeToken(t, drain(t, a, "welcome"))
	b := joinT(t, h, "ua-b")
	drain(t, b, "welcome")
	drain(t, a, "peer-joined")

	payload := json.RawMessage(`{"kind":"offer"}`)

	if err := h.Relay("bogus", b.ID(), payload); !errors.Is(err, ErrBadToken) {
		t.Fatalf("bad token: got %v, want ErrBadToken", err)
	}
	if err := h.Relay(tokenA, "nope", payload); !errors.Is(err, ErrUnknownPeer) {
		t.Fatalf("unknown peer: got %v, want ErrUnknownPeer", err)
	}
	if err := h.Relay(tokenA, b.ID(), nil); !errors.Is(err, ErrBadPayload) {
		t.Fatalf("empty payload: got %v, want ErrBadPayload", err)
	}
	if err := h.Relay(tokenA, b.ID(), json.RawMessage(`null`)); !errors.Is(err, ErrBadPayload) {
		t.Fatalf("null payload: got %v, want ErrBadPayload", err)
	}
	big := json.RawMessage(`"` + strings.Repeat("x", maxSignalBytes) + `"`)
	if err := h.Relay(tokenA, b.ID(), big); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversized: got %v, want ErrTooLarge", err)
	}

	if err := h.Relay(tokenA, b.ID(), payload); err != nil {
		t.Fatalf("valid relay failed: %v", err)
	}
	ev := drain(t, b, "signal")
	var got struct {
		From string          `json:"from"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(ev.Data, &got); err != nil {
		t.Fatal(err)
	}
	if got.From != a.ID() {
		t.Fatalf("relayed from = %q, want %q", got.From, a.ID())
	}
	if string(got.Data) != string(payload) {
		t.Fatalf("payload altered in relay: %s", got.Data)
	}
}

func TestLeaveNotifiesOthersAndInvalidatesToken(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "ua-a")
	drain(t, a, "welcome")
	b := joinT(t, h, "ua-b")
	tokenB := welcomeToken(t, drain(t, b, "welcome"))
	drain(t, a, "peer-joined")

	b.Leave()
	b.Leave() // idempotent

	ev := drain(t, a, "peer-left")
	var gone struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(ev.Data, &gone); err != nil {
		t.Fatal(err)
	}
	if gone.ID != b.ID() {
		t.Fatalf("peer-left id = %q, want %q", gone.ID, b.ID())
	}
	if err := h.Relay(tokenB, a.ID(), json.RawMessage(`{}`)); !errors.Is(err, ErrBadToken) {
		t.Fatalf("token should be dead after leave, got %v", err)
	}
	if h.Count() != 1 {
		t.Fatalf("Count = %d, want 1", h.Count())
	}
}

func TestSlowPeerIsEvicted(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "ua-a")
	tokenA := welcomeToken(t, drain(t, a, "welcome"))
	b := joinT(t, h, "ua-b") // never drains its queue

	// Fill b's buffer past capacity; the hub must evict rather than block.
	for i := 0; i < eventBuffer+2; i++ {
		_ = h.Relay(tokenA, b.ID(), json.RawMessage(`{"n":1}`))
	}

	select {
	case <-b.Closed():
	default:
		t.Fatal("slow peer was not evicted")
	}
}

func TestNamesAndDeviceKinds(t *testing.T) {
	if n := randomName(); len(strings.Fields(n)) != 2 {
		t.Fatalf("randomName() = %q, want two words", n)
	}
	cases := map[string]string{
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)": "phone",
		"Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)":          "tablet",
		"Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile":        "phone",
		"Mozilla/5.0 (Linux; Android 14; SM-X910)":               "tablet",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64)":              "desktop",
		"": "desktop",
	}
	for ua, want := range cases {
		if got := deviceKind(ua); got != want {
			t.Errorf("deviceKind(%q) = %q, want %q", ua, got, want)
		}
	}
}

func TestDetachWithoutResumeKeyRemovesImmediately(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "ua-a")
	drain(t, a, "welcome")
	b := joinT(t, h, "ua-b")
	drain(t, b, "welcome")
	drain(t, a, "peer-joined")

	b.Detach()
	drain(t, a, "peer-left")
	if h.Count() != 1 {
		t.Fatalf("Count = %d, want 1", h.Count())
	}
}

func TestResumeKeepsIdentityAndSuppressesChurn(t *testing.T) {
	h := NewHub()
	h.Grace = time.Minute // ample; resume happens synchronously below
	a := joinT(t, h, "ua-a")
	drain(t, a, "welcome")

	b1, err := h.Join("ua-b", "resume-b")
	if err != nil {
		t.Fatal(err)
	}
	tokenB := welcomeToken(t, drain(t, b1, "welcome"))
	drain(t, a, "peer-joined")

	b1.Detach()
	// Within the grace window a should NOT hear peer-left.
	select {
	case ev := <-a.Events():
		t.Fatalf("unexpected event for a during grace: %q", ev.Type)
	default:
	}

	b2, err := h.Join("ua-b", "resume-b")
	if err != nil {
		t.Fatal(err)
	}
	if b2.ID() != b1.ID() {
		t.Fatalf("resumed ID = %q, want %q", b2.ID(), b1.ID())
	}
	if tok := welcomeToken(t, drain(t, b2, "welcome")); tok != tokenB {
		t.Fatalf("resumed token changed")
	}
	// No spurious churn for a.
	select {
	case ev := <-a.Events():
		t.Fatalf("unexpected event for a after resume: %q", ev.Type)
	default:
	}
	// The token still relays after resume.
	if err := h.Relay(tokenB, a.ID(), json.RawMessage(`{}`)); err != nil {
		t.Fatalf("relay after resume: %v", err)
	}
	drain(t, a, "signal")

	// A stale detach from the first attachment must be a no-op now.
	b1.Detach()
	if h.Count() != 2 {
		t.Fatalf("stale detach removed peer: Count = %d, want 2", h.Count())
	}
}

func TestGraceExpiryRemovesDetachedPeer(t *testing.T) {
	h := NewHub()
	h.Grace = 10 * time.Millisecond
	a := joinT(t, h, "ua-a")
	drain(t, a, "welcome")
	b, err := h.Join("ua-b", "resume-b")
	if err != nil {
		t.Fatal(err)
	}
	drain(t, b, "welcome")
	drain(t, a, "peer-joined")

	b.Detach()
	deadline := time.After(2 * time.Second)
	for h.Count() != 1 {
		select {
		case <-deadline:
			t.Fatal("detached peer never expired")
		case <-time.After(5 * time.Millisecond):
		}
	}
	ev := <-a.Events()
	if ev.Type != "peer-left" {
		t.Fatalf("got %q, want peer-left", ev.Type)
	}
}

func TestJoinRejectsBeyondMaxPeers(t *testing.T) {
	h := NewHub()
	h.MaxPeers = 2
	joinT(t, h, "ua-1")
	joinT(t, h, "ua-2")
	if _, err := h.Join("ua-3", ""); !errors.Is(err, ErrTooManyPeers) {
		t.Fatalf("got %v, want ErrTooManyPeers", err)
	}
	if h.Count() != 2 {
		t.Fatalf("Count = %d, want 2", h.Count())
	}
}

func TestRelayRateLimit(t *testing.T) {
	h := NewHub()
	h.RelayRate = 0.001 // effectively no refill during the test
	h.RelayBurst = 3
	a := joinT(t, h, "ua-a")
	tokenA := welcomeToken(t, drain(t, a, "welcome"))
	b := joinT(t, h, "ua-b")
	drain(t, b, "welcome")
	drain(t, a, "peer-joined")

	for i := 0; i < 3; i++ {
		if err := h.Relay(tokenA, b.ID(), json.RawMessage(`{}`)); err != nil {
			t.Fatalf("relay %d within burst failed: %v", i, err)
		}
	}
	if err := h.Relay(tokenA, b.ID(), json.RawMessage(`{}`)); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("got %v, want ErrRateLimited", err)
	}
}

func TestRelayCountAndBrowserLabels(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "ua-a")
	tokenA := welcomeToken(t, drain(t, a, "welcome"))
	b := joinT(t, h, "ua-b")
	drain(t, b, "welcome")
	drain(t, a, "peer-joined")
	if err := h.Relay(tokenA, b.ID(), json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if n := h.RelayCount(); n != 1 {
		t.Fatalf("RelayCount = %d, want 1", n)
	}

	cases := map[string]string{
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36":      "Chrome · Windows",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Gecko/20100101 Firefox/121.0":               "Firefox · macOS",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Safari/604.1":           "Safari · iOS",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) FxiOS/120.0 Mobile Safari/605.1.15":  "Firefox · iOS",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) EdgiOS/120.0 Mobile Safari/605.1.15": "Edge · iOS",
		"Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 EdgA/120.0 Mobile":            "Edge · Android",
		"Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) Safari/604.1":                    "Safari · iOS",
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Edg/120.0 Chrome/120 Safari/537.36":      "Edge · Linux",
		"curl/8.0": "Browser",
	}
	for ua, want := range cases {
		if got := browserLabel(ua); got != want {
			t.Errorf("browserLabel(%q) = %q, want %q", ua, got, want)
		}
	}
}

func TestNormalizeName(t *testing.T) {
	ok := map[string]string{
		"  Office  Laptop ": "Office Laptop",
		"Notebook do João":  "Notebook do João",
		"a":                 "a",
		"Tab\tSeparated":    "Tab Separated",
	}
	for in, want := range ok {
		got, valid := normalizeName(in)
		if !valid || got != want {
			t.Errorf("normalizeName(%q) = %q, %v; want %q, true", in, got, valid, want)
		}
	}
	bad := []string{
		"",
		"   ",
		strings.Repeat("x", MaxNameRunes+1),
		"Swift\u200bOtter", // zero-width space: a visual twin of another name
		"Bell\x07",
		"Right\u202eToLeft",
		"\xff\xfe",
	}
	for _, in := range bad {
		if got, valid := normalizeName(in); valid {
			t.Errorf("normalizeName(%q) = %q, true; want invalid", in, got)
		}
	}
}

func TestRenameAnnouncesAndEnforcesUniqueness(t *testing.T) {
	h := NewHub()
	a := joinT(t, h, "ua-a")
	tokenA := welcomeToken(t, drain(t, a, "welcome"))
	b := joinT(t, h, "ua-b")
	tokenB := welcomeToken(t, drain(t, b, "welcome"))
	drain(t, a, "peer-joined")

	info, err := h.Rename(tokenA, "  Office   Laptop  ")
	if err != nil {
		t.Fatalf("Rename: %v", err)
	}
	if info.Name != "Office Laptop" {
		t.Fatalf("Name = %q, want %q (normalized)", info.Name, "Office Laptop")
	}

	var got struct{ ID, Name string }
	if err := json.Unmarshal(drain(t, b, "peer-renamed").Data, &got); err != nil {
		t.Fatal(err)
	}
	if got.ID != a.ID() || got.Name != "Office Laptop" {
		t.Fatalf("peer-renamed = %+v, want a=%q", got, a.ID())
	}
	// The renamer learns the outcome from the call, not from an event.
	select {
	case ev := <-a.Events():
		t.Fatalf("unexpected self event %q", ev.Type)
	default:
	}

	// Case-insensitive collision from another peer.
	if _, err := h.Rename(tokenB, "office laptop"); !errors.Is(err, ErrNameTaken) {
		t.Fatalf("Rename to a taken name = %v, want ErrNameTaken", err)
	}
	// Re-asserting your own name is a no-op, not a conflict (clients replay
	// their preferred name after every reconnect).
	if _, err := h.Rename(tokenA, "Office Laptop"); err != nil {
		t.Fatalf("idempotent rename: %v", err)
	}
	select {
	case ev := <-b.Events():
		t.Fatalf("no-op rename broadcast %q", ev.Type)
	default:
	}

	if _, err := h.Rename(tokenA, " "); !errors.Is(err, ErrBadName) {
		t.Fatalf("Rename to blank = %v, want ErrBadName", err)
	}
	if _, err := h.Rename("nope", "Whatever"); !errors.Is(err, ErrBadToken) {
		t.Fatalf("Rename with bad token = %v, want ErrBadToken", err)
	}
}

func TestJoinNamesAreUnique(t *testing.T) {
	h := NewHub()
	seen := make(map[string]bool)
	var joined []*Peer
	for i := 0; i < defaultMaxPeers; i++ {
		p := joinT(t, h, "ua")
		var w struct {
			You PeerInfo `json:"you"`
		}
		if err := json.Unmarshal(drain(t, p, "welcome").Data, &w); err != nil {
			t.Fatal(err)
		}
		if seen[strings.ToLower(w.You.Name)] {
			t.Fatalf("duplicate name assigned on join: %q", w.You.Name)
		}
		seen[strings.ToLower(w.You.Name)] = true
		joined = append(joined, p)
		// Everyone hears the join; drain so no queue overflows and evicts a
		// peer, which would free its name and mask a collision.
		for _, q := range joined {
			drainAll(q)
		}
	}
	if h.Count() != defaultMaxPeers {
		t.Fatalf("Count = %d, want %d (a peer was evicted)", h.Count(), defaultMaxPeers)
	}
}

// drainAll empties a peer's pending events so the buffered channel never
// overflows during bulk-join tests.
func drainAll(p *Peer) {
	for {
		select {
		case <-p.Events():
		default:
			return
		}
	}
}

func TestDetachedPeersDoNotStarveLiveJoins(t *testing.T) {
	h := NewHub()
	h.MaxPeers = 2
	h.Grace = time.Minute

	a, err := h.Join("ua-a", "resume-peer-a")
	if err != nil {
		t.Fatal(err)
	}
	drain(t, a, "welcome")
	b, err := h.Join("ua-b", "resume-peer-b")
	if err != nil {
		t.Fatal(err)
	}
	drain(t, b, "welcome")
	drain(t, a, "peer-joined")

	// Detach a (stays in grace window). Calling Detach twice must be a safe no-op.
	a.Detach()
	a.Detach()

	// Hub is at MaxPeers=2, but a is detached: a new live peer must evict a
	// rather than receiving ErrTooManyPeers.
	c, err := h.Join("ua-c", "resume-peer-c")
	if err != nil {
		t.Fatalf("live join blocked by detached peer: %v", err)
	}
	drain(t, c, "welcome")
	if h.Count() != 2 {
		t.Fatalf("Count = %d, want 2", h.Count())
	}
}

func TestShortResumeKeyIgnored(t *testing.T) {
	h := NewHub()
	h.Grace = time.Minute

	a, err := h.Join("ua-a", "short")
	if err != nil {
		t.Fatal(err)
	}
	drain(t, a, "welcome")

	// Short key must not match a (which would hijack a's identity).
	b, err := h.Join("ua-b", "short")
	if err != nil {
		t.Fatal(err)
	}
	drain(t, b, "welcome")
	if b.ID() == a.ID() {
		t.Fatal("short resume key collided and reused another peer's identity")
	}
}
