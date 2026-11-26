package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// keysTestFixture is the ed25519 public key line from testdata/ed25519.pub.
func keysTestFixtureLine(t *testing.T) string {
	t.Helper()
	raw := readFixture(t, "testdata/ed25519.pub")
	return strings.TrimSpace(string(raw))
}

type keysCapture struct {
	lastUserHeader string
	lastAccept     string
}

// keysTestServer starts a TLS-free mock of Gerrit's sshkeys endpoint.
func keysTestServer(t *testing.T, status int, cap *keysCapture) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	fixture := keysTestFixtureLine(t)
	body := ")]}'\n" + string(mustMarshalKeysResponse(t, fixture))
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != http.MethodGet {
			t.Errorf("unexpected method %s", r.Method)
		}
		if r.URL.Path != "/a/accounts/self/sshkeys" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		cap.lastUserHeader = r.Header.Get("X-Remote-User")
		cap.lastAccept = r.Header.Get("Accept")
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

func mustMarshalKeysResponse(t *testing.T, fixture string) []byte {
	t.Helper()
	entries := []map[string]any{
		{"ssh_public_key": fixture, "valid": true},
		{"ssh_public_key": "ssh-ed25519 AAAA!!!not-a-key", "valid": true}, // unparsable -> skipped
		{"ssh_public_key": fixture, "valid": false},                       // invalid -> skipped
	}
	b, err := json.Marshal(entries)
	if err != nil {
		t.Fatalf("marshal response: %v", err)
	}
	return b
}

func newTestKeys(baseURL string, now *time.Time, ttl time.Duration) *GerritKeys {
	return &GerritKeys{
		BaseURL:    baseURL,
		UserHeader: "X-Remote-User",
		TTL:        ttl,
		Now:        func() time.Time { return *now },
	}
}

func TestGerritKeysFetchesThroughPrefix(t *testing.T) {
	var cap keysCapture
	srv, _ := keysTestServer(t, http.StatusOK, &cap)
	now := time.Now()
	gk := newTestKeys(srv.URL, &now, time.Minute)

	keys, err := gk.Keys(context.Background(), "agent", false)
	if err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if len(keys) != 1 {
		t.Fatalf("got %d keys, want 1", len(keys))
	}
	want := fixturePublicKey(t, "ed25519")
	if string(keys[0].Marshal()) != string(want.Marshal()) {
		t.Errorf("key mismatch: got %x, want %x", keys[0].Marshal(), want.Marshal())
	}

	if cap.lastUserHeader != "agent" {
		t.Errorf("X-Remote-User header = %q, want %q", cap.lastUserHeader, "agent")
	}
	if cap.lastAccept != "application/json" {
		t.Errorf("Accept header = %q, want %q", cap.lastAccept, "application/json")
	}
}

func TestGerritKeysCachesWithinTTL(t *testing.T) {
	var cap keysCapture
	srv, hits := keysTestServer(t, http.StatusOK, &cap)
	now := time.Now()
	gk := newTestKeys(srv.URL, &now, time.Minute)

	if _, err := gk.Keys(context.Background(), "agent", false); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if _, err := gk.Keys(context.Background(), "agent", false); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if got := hits.Load(); got != 1 {
		t.Errorf("server hit %d times, want 1", got)
	}
}

func TestGerritKeysRefreshBypassesCache(t *testing.T) {
	var cap keysCapture
	srv, hits := keysTestServer(t, http.StatusOK, &cap)
	now := time.Now()
	gk := newTestKeys(srv.URL, &now, time.Minute)

	if _, err := gk.Keys(context.Background(), "agent", false); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if _, err := gk.Keys(context.Background(), "agent", true); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if got := hits.Load(); got != 2 {
		t.Errorf("server hit %d times, want 2", got)
	}
}

func TestGerritKeysRefetchesAfterTTL(t *testing.T) {
	var cap keysCapture
	srv, hits := keysTestServer(t, http.StatusOK, &cap)
	now := time.Now()
	gk := newTestKeys(srv.URL, &now, time.Minute)

	if _, err := gk.Keys(context.Background(), "agent", false); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	now = now.Add(2 * time.Minute) // advance past the TTL
	if _, err := gk.Keys(context.Background(), "agent", false); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if got := hits.Load(); got != 2 {
		t.Errorf("server hit %d times, want 2", got)
	}
}

func TestGerritKeysNon200IsAnErrorAndUncached(t *testing.T) {
	var cap keysCapture
	srv, hits := keysTestServer(t, http.StatusInternalServerError, &cap)
	now := time.Now()
	gk := newTestKeys(srv.URL, &now, time.Minute)

	if _, err := gk.Keys(context.Background(), "agent", false); err == nil {
		t.Fatalf("Keys returned nil error on 500")
	}
	if _, err := gk.Keys(context.Background(), "agent", false); err == nil {
		t.Fatalf("Keys returned nil error on 500")
	}
	if got := hits.Load(); got != 2 {
		t.Errorf("server hit %d times, want 2 (failed fetch must not poison the cache)", got)
	}
}

func TestGerritKeysPropagatesContextCancel(t *testing.T) {
	var cap keysCapture
	srv, _ := keysTestServer(t, http.StatusOK, &cap)
	now := time.Now()
	gk := newTestKeys(srv.URL, &now, time.Minute)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := gk.Keys(ctx, "agent", false); err == nil {
		t.Fatalf("Keys returned nil error after context cancel")
	}
}
