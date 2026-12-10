package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSecurityHeadersAndNoStore(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	h := securityHeaders(noStore(inner))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := rec.Header().Get("Referrer-Policy"); got != "no-referrer" {
		t.Errorf("Referrer-Policy = %q, want no-referrer", got)
	}
	csp := rec.Header().Get("Content-Security-Policy")
	for _, want := range []string{"default-src 'self'", "script-src 'self'", "frame-ancestors 'none'"} {
		if !strings.Contains(csp, want) {
			t.Errorf("CSP %q missing %q", csp, want)
		}
	}
}

func TestAddrsHandler(t *testing.T) {
	// Explicit non-wildcard host reports only that bound address.
	rec := httptest.NewRecorder()
	addrsHandler("192.168.1.42:8443")(rec, httptest.NewRequest(http.MethodGet, "/addrs", nil))
	var out struct {
		URLs []string `json:"urls"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.URLs) != 1 || out.URLs[0] != "https://192.168.1.42:8443" {
		t.Fatalf("specific bind urls = %v", out.URLs)
	}

	// Ephemeral port 0 returns empty list.
	rec = httptest.NewRecorder()
	addrsHandler("127.0.0.1:0")(rec, httptest.NewRequest(http.MethodGet, "/addrs", nil))
	out.URLs = nil
	if err := json.NewDecoder(rec.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.URLs) != 0 {
		t.Fatalf("port 0 urls = %v, want empty", out.URLs)
	}
}
