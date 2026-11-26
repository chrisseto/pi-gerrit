package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// KeySource resolves the SSH public keys registered for a Gerrit account.
type KeySource interface {
	Keys(ctx context.Context, user string, refresh bool) ([]ssh.PublicKey, error)
}

// GerritKeys fetches SSH keys for an account from Gerrit's internal REST API
// and caches the result for TTL.
type GerritKeys struct {
	BaseURL    string        // --gerrit-url
	UserHeader string        // --user-header
	TTL        time.Duration // --key-ttl
	Client     *http.Client  // 5s timeout
	Now        func() time.Time

	mu    sync.Mutex
	cache map[string]cacheEntry
}

type cacheEntry struct {
	keys      []ssh.PublicKey
	fetchedAt time.Time
}

type sshKeyEntry struct {
	SSHPublicKey string `json:"ssh_public_key"`
	Valid        bool   `json:"valid"`
}

func (g *GerritKeys) client() *http.Client {
	if g.Client != nil {
		return g.Client
	}
	return &http.Client{Timeout: 5 * time.Second}
}

func (g *GerritKeys) now() time.Time {
	if g.Now != nil {
		return g.Now()
	}
	return time.Now()
}

func (g *GerritKeys) cached(user string) ([]ssh.PublicKey, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cache == nil {
		return nil, false
	}
	e, ok := g.cache[user]
	if !ok {
		return nil, false
	}
	if g.now().Sub(e.fetchedAt) >= g.TTL {
		delete(g.cache, user)
		return nil, false
	}
	return append([]ssh.PublicKey(nil), e.keys...), true
}

func (g *GerritKeys) store(user string, keys []ssh.PublicKey) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cache == nil {
		g.cache = make(map[string]cacheEntry)
	}
	g.cache[user] = cacheEntry{
		keys:      append([]ssh.PublicKey(nil), keys...),
		fetchedAt: g.now(),
	}
}

// Keys returns the SSH public keys currently registered for user. When
// refresh is true, the cache is bypassed and the keys are re-fetched.
func (g *GerritKeys) Keys(ctx context.Context, user string, refresh bool) ([]ssh.PublicKey, error) {
	if !refresh {
		if keys, ok := g.cached(user); ok {
			return keys, nil
		}
	}
	keys, err := g.fetch(ctx, user)
	if err != nil {
		return nil, err
	}
	g.store(user, keys)
	return append([]ssh.PublicKey(nil), keys...), nil
}

// fetch retrieves and parses the keys from Gerrit. Non-200 responses and
// unparsable responses are errors.
func (g *GerritKeys) fetch(ctx context.Context, user string) ([]ssh.PublicKey, error) {
	url := strings.TrimSuffix(g.BaseURL, "/") + "/a/accounts/self/sshkeys"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("gerrit keys request: %w", err)
	}
	req.Header.Set(g.UserHeader, user)
	req.Header.Set("Accept", "application/json")

	resp, err := g.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("gerrit keys fetch: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("gerrit keys fetch: status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("gerrit keys fetch: read body: %w", err)
	}

	// strip the JSON-prefix (XSSI-style) line, e.g. ")]}'"
	if line, rest, found := strings.Cut(string(body), "\n"); found && strings.HasPrefix(line, ")]}'") {
		body = []byte(rest)
	}

	var entries []sshKeyEntry
	if err := json.Unmarshal(body, &entries); err != nil {
		return nil, fmt.Errorf("gerrit keys fetch: parse body: %w", err)
	}

	var keys []ssh.PublicKey
	for _, e := range entries {
		if !e.Valid {
			continue
		}
		key, _, _, _, err := ssh.ParseAuthorizedKey([]byte(e.SSHPublicKey))
		if err != nil {
			continue // skip unparsable entries
		}
		keys = append(keys, key)
	}
	return keys, nil
}
