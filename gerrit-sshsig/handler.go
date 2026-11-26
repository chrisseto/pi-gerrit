package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"golang.org/x/crypto/ssh"
)

// AuthConfig configures the /auth verifier.
type AuthConfig struct {
	Namespace  string
	UserHeader string
	MaxBody    int64
}

// NewAuthHandler builds the /auth handler: it verifies a signed Gerrit REST
// request and, on success, sets the trusted username header on the response.
// Any failure answers 401 with body "unauthorized"; the reason is logged
// server-side (user, reason, remote — never the signature).
func NewAuthHandler(cfg AuthConfig, keys KeySource, guard *ReplayGuard, log *slog.Logger) http.Handler {
	return &authHandler{cfg: cfg, keys: keys, guard: guard, log: log}
}

type authHandler struct {
	cfg   AuthConfig
	keys  KeySource
	guard *ReplayGuard
	log   *slog.Logger
}

func (h *authHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	method := r.Header.Get("X-Forwarded-Method")
	uri := r.Header.Get("X-Forwarded-Uri")
	user := r.Header.Get("X-Gerrit-Sig-User")
	timeHeader := r.Header.Get("X-Gerrit-Sig-Time")
	nonce := r.Header.Get("X-Gerrit-Sig-Nonce")
	bodyHashHeader := r.Header.Get("X-Gerrit-Sig-Body")
	sigHeader := r.Header.Get("X-Gerrit-Sig")

	fail := func(reason string) {
		h.log.Warn("signed request rejected", "user", user, "reason", reason, "remote", r.RemoteAddr)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte("unauthorized"))
	}

	// 1. all headers required
	var missing []string
	if method == "" {
		missing = append(missing, "X-Forwarded-Method")
	}
	if uri == "" {
		missing = append(missing, "X-Forwarded-Uri")
	}
	if user == "" {
		missing = append(missing, "X-Gerrit-Sig-User")
	}
	if timeHeader == "" {
		missing = append(missing, "X-Gerrit-Sig-Time")
	}
	if nonce == "" {
		missing = append(missing, "X-Gerrit-Sig-Nonce")
	}
	if bodyHashHeader == "" {
		missing = append(missing, "X-Gerrit-Sig-Body")
	}
	if sigHeader == "" {
		missing = append(missing, "X-Gerrit-Sig")
	}
	if len(missing) > 0 {
		fail("missing header " + strings.Join(missing, ", "))
		return
	}

	ts, err := strconv.ParseInt(timeHeader, 10, 64)
	if err != nil {
		fail("invalid time header")
		return
	}

	req := SignedRequest{
		User:       user,
		Method:     method,
		URI:        uri,
		Time:       ts,
		Nonce:      nonce,
		BodySHA256: bodyHashHeader,
	}
	if err := ValidateFields(req); err != nil {
		fail("invalid field: " + err.Error())
		return
	}

	// 2. time window
	if err := h.guard.CheckTime(ts); err != nil {
		fail("timestamp out of skew window")
		return
	}

	// 3. body hash
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, h.cfg.MaxBody))
	if err != nil {
		fail("body exceeds limit or unreadable")
		return
	}
	digest := sha256.Sum256(body)
	if hex.EncodeToString(digest[:]) != req.BodySHA256 {
		fail("body hash mismatch")
		return
	}

	// 4. signature decode + parse
	blob, err := base64.StdEncoding.DecodeString(sigHeader)
	if err != nil {
		fail("signature base64 decode failed")
		return
	}
	sig, err := ParseSignature(blob)
	if err != nil {
		fail("signature parse failed")
		return
	}

	// 5. the signature must belong to a key registered for the user
	publicKeys, err := h.keys.Keys(r.Context(), user, false)
	if err != nil {
		fail("key lookup failed")
		return
	}
	if !keyRegistered(sig, publicKeys) {
		// refetch once — a key may have been added since the last fetch
		publicKeys, err = h.keys.Keys(r.Context(), user, true)
		if err != nil {
			fail("key lookup failed")
			return
		}
		if !keyRegistered(sig, publicKeys) {
			fail("key not registered")
			return
		}
	}

	// 6. signature verification over the canonical message
	if err := sig.Verify(h.cfg.Namespace, BuildMessage(req)); err != nil {
		fail("signature verification failed")
		return
	}

	// 7. consume the nonce (only after the signature verified)
	if err := h.guard.Consume(user, nonce, ts); err != nil {
		fail("nonce already consumed")
		return
	}

	// 8. success
	w.Header().Set(h.cfg.UserHeader, user)
	w.WriteHeader(http.StatusOK)
	h.log.Info("signed request verified", "user", user, "method", method, "uri", uri)
}

func keyRegistered(sig *Signature, registered []ssh.PublicKey) bool {
	signed := sig.PublicKey.Marshal()
	for _, key := range registered {
		if bytes.Equal(key.Marshal(), signed) {
			return true
		}
	}
	return false
}
