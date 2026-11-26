package main

import (
	"fmt"
	"sync"
	"time"
)

// ReplayGuard rejects stale and future signed requests and remembers
// consumed nonces for the skew window, so signed requests can't be replayed.
type ReplayGuard struct {
	MaxSkew time.Duration
	Now     func() time.Time

	mu   sync.Mutex
	seen map[string]int64 // "user:nonce" → expiry (unix seconds)
}

func (g *ReplayGuard) now() time.Time {
	if g.Now != nil {
		return g.Now()
	}
	return time.Now()
}

// CheckTime rejects timestamps more than MaxSkew away from now.
func (g *ReplayGuard) CheckTime(ts int64) error {
	delta := g.now().Unix() - ts
	if delta < 0 {
		delta = -delta
	}
	if time.Duration(delta)*time.Second > g.MaxSkew {
		return fmt.Errorf("ssh: timestamp %d out of skew window", ts)
	}
	return nil
}

// Consume records the nonce for the skew window. It fails when the nonce was
// already consumed (within the window). Entries whose expiry has passed are
// purged on every call.
func (g *ReplayGuard) Consume(user, nonce string, ts int64) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.seen == nil {
		g.seen = make(map[string]int64)
	}
	now := g.now().Unix()
	for key, exp := range g.seen {
		if exp < now {
			delete(g.seen, key)
		}
	}
	key := user + ":" + nonce
	if _, ok := g.seen[key]; ok {
		return fmt.Errorf("ssh: nonce already consumed")
	}
	g.seen[key] = ts + int64(g.MaxSkew/time.Second)
	return nil
}
