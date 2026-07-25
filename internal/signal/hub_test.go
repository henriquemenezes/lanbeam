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
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36": "Chrome · Windows",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Gecko/20100101 Firefox/121.0":          "Firefox · macOS",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Safari/604.1":      "Safari · iOS",
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Edg/120.0 Chrome/120 Safari/537.36": "Edge · Linux",
		"curl/8.0": "Browser",
	}
	for ua, want := range cases {
		if got := browserLabel(ua); got != want {
			t.Errorf("browserLabel(%q) = %q, want %q", ua, got, want)
		}
	}
}
