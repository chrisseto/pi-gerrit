package main

import (
	"testing"
	"time"
)

func replayTestGuard(now *time.Time, skew time.Duration) *ReplayGuard {
	return &ReplayGuard{MaxSkew: skew, Now: func() time.Time { return *now }}
}

func TestCheckTime(t *testing.T) {
	now := time.Now()
	g := replayTestGuard(&now, 60*time.Second)

	if err := g.CheckTime(now.Unix() - 60); err != nil {
		t.Errorf("at -60s: %v, want nil (window is inclusive)", err)
	}
	if err := g.CheckTime(now.Unix() + 60); err != nil {
		t.Errorf("at +60s: %v, want nil (window is inclusive)", err)
	}
	if err := g.CheckTime(now.Unix() - 61); err == nil {
		t.Errorf("stale timestamp (-61s) accepted, want error")
	}
	if err := g.CheckTime(now.Unix() + 61); err == nil {
		t.Errorf("future timestamp (+61s) accepted, want error")
	}
}

func TestConsumeFirstUsePassesSecondFails(t *testing.T) {
	now := time.Now()
	g := replayTestGuard(&now, 60*time.Second)
	ts := now.Unix()

	if err := g.Consume("agent", "abc123", ts); err != nil {
		t.Fatalf("first use: %v", err)
	}
	if err := g.Consume("agent", "abc123", ts); err == nil {
		t.Fatalf("second use accepted, want error")
	}
	// a different user with the same nonce is unaffected
	if err := g.Consume("other", "abc123", ts); err != nil {
		t.Errorf("different user: %v, want nil", err)
	}
	// a different nonce for the same user is unaffected
	if err := g.Consume("agent", "def456", ts); err != nil {
		t.Errorf("different nonce: %v, want nil", err)
	}
}

func TestConsumeEntriesExpire(t *testing.T) {
	now := time.Now()
	g := replayTestGuard(&now, 60*time.Second)
	ts := now.Unix()

	if err := g.Consume("agent", "abc123", ts); err != nil {
		t.Fatalf("first use: %v", err)
	}
	if err := g.Consume("agent", "abc123", ts); err == nil {
		t.Fatalf("second use accepted, want error")
	}

	// advance past the skew window; the entry must vanish
	now = now.Add(2 * time.Minute)
	if err := g.Consume("agent", "abc123", ts); err != nil {
		t.Errorf("after expiry, reuse: %v, want nil", err)
	}
}
