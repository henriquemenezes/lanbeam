package signal

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// sseClient consumes one /events stream, exposing parsed events and raw
// comment lines (keep-alive pings) as they arrive.
type sseClient struct {
	t        *testing.T
	resp     *http.Response
	events   chan Event
	comments chan string
}

func openSSE(t *testing.T, baseURL, resume string) *sseClient {
	t.Helper()
	url := baseURL + "/events"
	if resume != "" {
		url += "?resume=" + resume
	}
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("GET /events = %d (%s)", resp.StatusCode, bytes.TrimSpace(body))
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Fatalf("Content-Type = %q", ct)
	}
	c := &sseClient{t: t, resp: resp, events: make(chan Event, 16), comments: make(chan string, 16)}
	go func() {
		defer close(c.events)
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 0, 128*1024), 1024*1024)
		var ev Event
		for scanner.Scan() {
			line := scanner.Text()
			switch {
			case strings.HasPrefix(line, ":"):
				c.comments <- strings.TrimSpace(line[1:])
			case strings.HasPrefix(line, "event: "):
				ev.Type = line[len("event: "):]
			case strings.HasPrefix(line, "data: "):
				ev.Data = json.RawMessage(line[len("data: "):])
			case line == "" && ev.Type != "":
				c.events <- ev
				ev = Event{}
			}
		}
	}()
	return c
}

func (c *sseClient) next(want string) (Event, error) {
	select {
	case ev, ok := <-c.events:
		if !ok {
			return Event{}, fmt.Errorf("stream closed while waiting for %q", want)
		}
		if ev.Type != want {
			return ev, fmt.Errorf("got event %q, want %q", ev.Type, want)
		}
		return ev, nil
	case <-time.After(3 * time.Second):
		return Event{}, fmt.Errorf("timed out waiting for %q", want)
	}
}

func (c *sseClient) mustNext(want string) Event {
	c.t.Helper()
	ev, err := c.next(want)
	if err != nil {
		c.t.Fatal(err)
	}
	return ev
}

// expectQuiet asserts no event arrives within d.
func (c *sseClient) expectQuiet(d time.Duration) {
	c.t.Helper()
	select {
	case ev, ok := <-c.events:
		if ok {
			c.t.Fatalf("unexpected event %q", ev.Type)
		}
	case <-time.After(d):
	}
}

func (c *sseClient) close() { c.resp.Body.Close() }

type welcome struct {
	You   PeerInfo   `json:"you"`
	Token string     `json:"token"`
	Peers []PeerInfo `json:"peers"`
}

func (c *sseClient) welcome() welcome {
	c.t.Helper()
	var w welcome
	if err := json.Unmarshal(c.mustNext("welcome").Data, &w); err != nil {
		c.t.Fatal(err)
	}
	return w
}

func postSignal(t *testing.T, baseURL, token, to string, data any) *http.Response {
	t.Helper()
	body, err := json.Marshal(map[string]any{"token": token, "to": to, "data": data})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(baseURL+"/signal", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp
}

func newTestServer(t *testing.T, hub *Hub, opts Options) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(HandlerWithOptions(hub, opts))
	t.Cleanup(srv.Close)
	return srv
}

func TestHTTPWelcomeRosterAndRelay(t *testing.T) {
	hub := NewHub()
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	wa := a.welcome()
	if wa.You.ID == "" || wa.Token == "" || len(wa.Peers) != 0 {
		t.Fatalf("bad first welcome: %+v", wa)
	}

	b := openSSE(t, srv.URL, "")
	defer b.close()
	wb := b.welcome()
	if len(wb.Peers) != 1 || wb.Peers[0].ID != wa.You.ID {
		t.Fatalf("second roster = %+v", wb.Peers)
	}
	a.mustNext("peer-joined")

	if resp := postSignal(t, srv.URL, wa.Token, wb.You.ID, map[string]string{"kind": "offer"}); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("relay = %d, want 204", resp.StatusCode)
	}
	ev := b.mustNext("signal")
	var got struct {
		From string          `json:"from"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(ev.Data, &got); err != nil {
		t.Fatal(err)
	}
	if got.From != wa.You.ID || string(got.Data) != `{"kind":"offer"}` {
		t.Fatalf("relayed = %+v", got)
	}
}

func TestHTTPSignalErrorMapping(t *testing.T) {
	hub := NewHub()
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	wa := a.welcome()

	if resp := postSignal(t, srv.URL, "bogus", wa.You.ID, "x"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad token = %d, want 401", resp.StatusCode)
	}
	if resp := postSignal(t, srv.URL, wa.Token, "ghost", "x"); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown peer = %d, want 404", resp.StatusCode)
	}
	big := strings.Repeat("x", maxSignalBytes)
	if resp := postSignal(t, srv.URL, wa.Token, wa.You.ID, big); resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized = %d, want 413", resp.StatusCode)
	}
	huge := strings.Repeat("x", maxSignalBytes+4096)
	if resp := postSignal(t, srv.URL, wa.Token, wa.You.ID, huge); resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("over MaxBytesReader = %d, want 413", resp.StatusCode)
	}
	if resp := postSignal(t, srv.URL, wa.Token, wa.You.ID, nil); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("null payload = %d, want 400", resp.StatusCode)
	}
	resp, err := http.Post(srv.URL+"/signal", "application/json", strings.NewReader("{not json"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed = %d, want 400", resp.StatusCode)
	}
}

func TestHTTPKeepAlivePings(t *testing.T) {
	hub := NewHub()
	srv := newTestServer(t, hub, Options{PingInterval: 30 * time.Millisecond})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	a.welcome()

	pings := 0
	deadline := time.After(2 * time.Second)
	for pings < 2 {
		select {
		case c := <-a.comments:
			if c == "ping" {
				pings++
			}
		case <-deadline:
			t.Fatalf("saw only %d pings", pings)
		}
	}
}

func TestHTTPResumeAcrossReconnect(t *testing.T) {
	hub := NewHub()
	hub.Grace = 2 * time.Second
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	wa := a.welcome()

	b := openSSE(t, srv.URL, "resume-b")
	wb := b.welcome()
	a.mustNext("peer-joined")

	// Kill b's stream and reconnect within the grace window.
	b.close()
	b2 := openSSE(t, srv.URL, "resume-b")
	defer b2.close()
	wb2 := b2.welcome()
	if wb2.You.ID != wb.You.ID || wb2.Token != wb.Token {
		t.Fatalf("identity not resumed: %+v vs %+v", wb2.You, wb.You)
	}
	if len(wb2.Peers) != 1 || wb2.Peers[0].ID != wa.You.ID {
		t.Fatalf("resumed roster = %+v", wb2.Peers)
	}
	// a must not have seen churn.
	a.expectQuiet(150 * time.Millisecond)

	// The resumed token still relays.
	if resp := postSignal(t, srv.URL, wb2.Token, wa.You.ID, "hi"); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("relay after resume = %d, want 204", resp.StatusCode)
	}
	a.mustNext("signal")
}

func TestHTTPGraceExpiryBroadcastsPeerLeft(t *testing.T) {
	hub := NewHub()
	hub.Grace = 50 * time.Millisecond
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	a.welcome()

	b := openSSE(t, srv.URL, "resume-b")
	b.welcome()
	a.mustNext("peer-joined")

	b.close()
	a.mustNext("peer-left")
}

func TestHTTPPeerCapReturns503(t *testing.T) {
	hub := NewHub()
	hub.MaxPeers = 1
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	a.welcome()

	resp, err := http.Get(srv.URL + "/events")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("over-cap join = %d, want 503", resp.StatusCode)
	}
}

func TestHTTPStreamPerIPCapReturns429(t *testing.T) {
	hub := NewHub()
	srv := newTestServer(t, hub, Options{MaxStreamsPerIP: 2})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	a.welcome()
	b := openSSE(t, srv.URL, "")
	defer b.close()
	b.welcome()

	resp, err := http.Get(srv.URL + "/events")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("third stream = %d, want 429", resp.StatusCode)
	}
}

func TestHTTPRelayRateLimitReturns429(t *testing.T) {
	hub := NewHub()
	hub.RelayRate = 0.001
	hub.RelayBurst = 1
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	wa := a.welcome()
	b := openSSE(t, srv.URL, "")
	defer b.close()
	wb := b.welcome()
	a.mustNext("peer-joined")

	if resp := postSignal(t, srv.URL, wa.Token, wb.You.ID, "x"); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("first relay = %d, want 204", resp.StatusCode)
	}
	if resp := postSignal(t, srv.URL, wa.Token, wb.You.ID, "x"); resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("throttled relay = %d, want 429", resp.StatusCode)
	}
}

func TestHTTPHealthz(t *testing.T) {
	hub := NewHub()
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	a.welcome()

	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthz = %d, want 200", resp.StatusCode)
	}
	var health struct {
		Peers         int   `json:"peers"`
		Relays        int64 `json:"relays"`
		UptimeSeconds int64 `json:"uptimeSeconds"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	if health.Peers != 1 {
		t.Fatalf("healthz peers = %d, want 1", health.Peers)
	}
}

func postName(t *testing.T, baseURL, token, name string) (*http.Response, map[string]string) {
	t.Helper()
	body, err := json.Marshal(map[string]string{"token": token, "name": name})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(baseURL+"/name", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var payload map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decoding /name response: %v", err)
	}
	return resp, payload
}

func TestHTTPRenameAndConflict(t *testing.T) {
	hub := NewHub()
	srv := newTestServer(t, hub, Options{})

	a := openSSE(t, srv.URL, "")
	defer a.close()
	wa := a.welcome()
	b := openSSE(t, srv.URL, "")
	defer b.close()
	wb := b.welcome()
	a.mustNext("peer-joined")

	resp, payload := postName(t, srv.URL, wa.Token, "  Desktop  da Sala ")
	if resp.StatusCode != http.StatusOK || payload["name"] != "Desktop da Sala" {
		t.Fatalf("POST /name = %d %v, want 200 with the normalized name", resp.StatusCode, payload)
	}

	var ev struct{ ID, Name string }
	if err := json.Unmarshal(b.mustNext("peer-renamed").Data, &ev); err != nil {
		t.Fatal(err)
	}
	if ev.ID != wa.You.ID || ev.Name != "Desktop da Sala" {
		t.Fatalf("peer-renamed = %+v, want id=%q", ev, wa.You.ID)
	}

	// Conflicts, bad names and bad tokens each carry a user-facing message.
	for _, tc := range []struct {
		name  string
		token string
		want  int
	}{
		{"desktop da sala", wb.Token, http.StatusConflict},
		{"   ", wb.Token, http.StatusBadRequest},
		{strings.Repeat("x", MaxNameRunes+1), wb.Token, http.StatusBadRequest},
		{"Fine", "bogus-token", http.StatusUnauthorized},
	} {
		resp, payload := postName(t, srv.URL, tc.token, tc.name)
		if resp.StatusCode != tc.want {
			t.Errorf("POST /name %q = %d, want %d", tc.name, resp.StatusCode, tc.want)
		}
		if payload["error"] == "" {
			t.Errorf("POST /name %q: missing error message", tc.name)
		}
	}
	b.expectQuiet(100 * time.Millisecond) // no event for a rejected rename
}
