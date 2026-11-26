package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// signSSHSIG builds an SSHSIG blob per A3 so tests don't need ssh-keygen.
// The message spells out the canonical seven-line §2 message; the blob
// carries the public key, namespace, reserved (empty), hash alg (sha512)
// and the signature over the signed data.
func signSSHSIG(signer ssh.Signer, namespace string, msg []byte) []byte {
	digest := sha512.Sum512(msg)

	// signed data = SSHSIG + SSH strings namespace, reserved (empty), hash_alg, H(msg)
	signed := []byte("SSHSIG")
	signed = writeString(signed, namespace)
	signed = writeString(signed, "")
	signed = writeString(signed, "sha512")
	signed = writeString(signed, string(digest[:]))

	sig, err := signer.Sign(rand.Reader, signed)
	if err != nil {
		panic(err)
	}

	// the signature wire blob: SSH strings format, blob
	sigWire := []byte{}
	sigWire = writeString(sigWire, sig.Format)
	sigWire = writeString(sigWire, string(sig.Blob))

	// the blob: magic + uint32 version + SSH strings pubkey, namespace, reserved, hash_alg, signature
	blob := []byte("SSHSIG")
	blob = binary.BigEndian.AppendUint32(blob, 1)
	blob = writeString(blob, string(signer.PublicKey().Marshal()))
	blob = writeString(blob, namespace)
	blob = writeString(blob, "")
	blob = writeString(blob, "sha512")
	blob = writeString(blob, string(sigWire))
	return blob
}

func b64(blob []byte) string {
	return base64.StdEncoding.EncodeToString(blob)
}

func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func makeSigner(t *testing.T) (ssh.Signer, ssh.PublicKey) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("create signer: %v", err)
	}
	return signer, signer.PublicKey()
}

func randomNonce(t *testing.T) string {
	t.Helper()
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("read random nonce: %v", err)
	}
	return hex.EncodeToString(b)
}

// supportKeySource is the test KeySource implementation.
type supportKeySource struct {
	mu    sync.Mutex
	steps [][]ssh.PublicKey
	calls []bool
}

func (s *supportKeySource) Keys(_ context.Context, _ string, refresh bool) ([]ssh.PublicKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, refresh)
	i := len(s.calls) - 1
	if i < len(s.steps) {
		return s.steps[i], nil
	}
	if len(s.steps) == 0 {
		return nil, nil
	}
	return s.steps[len(s.steps)-1], nil
}

type authEnv struct {
	handler http.Handler
	keys    *supportKeySource
	guard   *ReplayGuard
	logBuf  *bytes.Buffer
	log     *slog.Logger
	cfg     AuthConfig
	now     *time.Time
	issh    ssh.PublicKey // fixture key for the interop test
}

func newAuthEnv(t *testing.T, now *time.Time, steps [][]ssh.PublicKey) *authEnv {
	t.Helper()
	cfg := AuthConfig{
		Namespace:  "gerrit-sshsig",
		UserHeader: "X-Remote-User",
		MaxBody:    10485760,
	}
	keys := &supportKeySource{steps: steps}
	guard := &ReplayGuard{MaxSkew: 60 * time.Second, Now: func() time.Time { return *now }}
	logBuf := &bytes.Buffer{}
	log := slog.New(slog.NewTextHandler(logBuf, nil))
	env := &authEnv{
		handler: NewAuthHandler(cfg, keys, guard, log),
		keys:    keys,
		guard:   guard,
		logBuf:  logBuf,
		log:     log,
		cfg:     cfg,
		now:     now,
	}
	return env
}

// signedMessage builds the canonical seven-line §2 message for the given fields.
func signedMessage(user, method, uri string, ts int64, nonce, bodyHash string) []byte {
	return BuildMessage(SignedRequest{
		User:       user,
		Method:     method,
		URI:        uri,
		Time:       ts,
		Nonce:      nonce,
		BodySHA256: bodyHash,
	})
}

type authRequest struct {
	user, method, uri string
	ts                int64
	nonce             string
	bodyHash          string
	sigBase64         string
	body              []byte
}

func sendRequest(t *testing.T, env *authEnv, a authRequest) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/a/accounts/self", bytes.NewReader(a.body))
	req.Header.Set("X-Forwarded-Method", a.method)
	req.Header.Set("X-Forwarded-Uri", a.uri)
	req.Header.Set("X-Gerrit-Sig-User", a.user)
	req.Header.Set("X-Gerrit-Sig-Time", strconv.FormatInt(a.ts, 10))
	req.Header.Set("X-Gerrit-Sig-Nonce", a.nonce)
	req.Header.Set("X-Gerrit-Sig-Body", a.bodyHash)
	req.Header.Set("X-Gerrit-Sig", a.sigBase64)
	w := httptest.NewRecorder()
	env.handler.ServeHTTP(w, req)
	return w
}

// signedRequest constructs a request signed over the fields it carries.
func signedRequest(t *testing.T, env *authEnv, signer ssh.Signer, namespace string, user, method, uri string, ts int64, nonce string, bodyHash string, body []byte) authRequest {
	t.Helper()
	msg := signedMessage(user, method, uri, ts, nonce, bodyHash)
	blob := signSSHSIG(signer, namespace, msg)
	return authRequest{
		user:      user,
		method:    method,
		uri:       uri,
		ts:        ts,
		nonce:     nonce,
		bodyHash:  bodyHash,
		sigBase64: b64(blob),
		body:      body,
	}
}

func defaultTestTime() time.Time {
	return time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)
}

func TestValidSignedRequest(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})

	nonce := randomNonce(t)
	body := []byte{}
	bodyHash := sha256Hex(body)
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, bodyHash, body)

	w := sendRequest(t, env, a)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %q)", w.Code, w.Body.String())
	}
	if got := w.Header().Get("X-Remote-User"); got != "agent" {
		t.Errorf("X-Remote-User = %q, want %q", got, "agent")
	}
	if w.Body.Len() != 0 {
		t.Errorf("body = %q, want empty", w.Body.String())
	}
	if len(env.keys.calls) != 1 {
		t.Errorf("key lookups = %d, want 1", len(env.keys.calls))
	}
	if env.keys.calls[0] {
		t.Errorf("first key lookup used refresh=true, want false")
	}
}

func TestMissingHeader(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)
	a.sigBase64 = "" // drop the signature header

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
	if w.Body.String() != "unauthorized" {
		t.Errorf("body = %q, want %q", w.Body.String(), "unauthorized")
	}
}

func TestBadField(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)
	a.nonce = "zzzz-not-hex" // invalid nonce — fields checked before any crypto

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
}

func TestSkewedTime(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	skewed := fakeNow.Unix() + 3600 // more than the 60s window into the future
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", skewed, nonce, sha256Hex(body), body)

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
}

func TestBodyHashMismatch(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	// sign over the empty body, then send a different body
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex([]byte{}), []byte{})
	a.body = []byte("tampered")

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
}

func TestGarbageSignature(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)
	a.sigBase64 = b64([]byte("not an sshsig blob"))

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
}

func TestWrongNamespace(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "wrong-namespace", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
	// the warn log must not contain the signature
	if strings.Contains(env.logBuf.String(), a.sigBase64) {
		t.Errorf("log contains the signature")
	}
}

func TestKeyNotRegistered(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, _ := makeSigner(t)
	otherSigner, otherKey := makeSigner(t)
	_ = otherSigner
	// first lookup returns only an unrelated key; the refresh must be attempted
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{otherKey}, {otherKey}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
	if len(env.keys.calls) != 2 {
		t.Fatalf("key lookups = %d, want 2 (initial + refresh)", len(env.keys.calls))
	}
	if env.keys.calls[0] || !env.keys.calls[1] {
		t.Errorf("key lookup refreshes = %v, want [false true]", env.keys.calls)
	}
	// still 401 even after refresh — this is the key-not-registered case
}

func TestRefreshRetrySucceeds(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	otherSigner, otherKey := makeSigner(t)
	_ = otherSigner
	// first lookup: wrong key; refresh: the right key
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{otherKey}, {key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)

	w := sendRequest(t, env, a)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	if len(env.keys.calls) != 2 || !env.keys.calls[1] {
		t.Errorf("key lookup refreshes = %v, want [false true]", env.keys.calls)
	}
}

func TestTamperedURI(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)
	a.uri = "/a/accounts/self?o=OTHER" // tampered — the signature doesn't cover this

	w := sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
}

func TestReplayedNonce(t *testing.T) {
	fakeNow := defaultTestTime()
	signer, key := makeSigner(t)
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{key}})
	nonce := randomNonce(t)
	body := []byte{}
	a := signedRequest(t, env, signer, "gerrit-sshsig", "agent", "GET", "/a/accounts/self", fakeNow.Unix(), nonce, sha256Hex(body), body)

	w := sendRequest(t, env, a)
	if w.Code != http.StatusOK {
		t.Fatalf("first request: status = %d, want 200", w.Code)
	}
	w = sendRequest(t, env, a)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("replay: status = %d, want 401", w.Code)
	}
}

func TestInteropSSHKeygenFixture(t *testing.T) {
	// the A2 test vector signed by testdata/gen.sh with a real ssh-keygen key
	fakeNow := time.Unix(testVector.Time, 0)
	fixtureKey := fixturePublicKey(t, "ed25519")
	env := newAuthEnv(t, &fakeNow, [][]ssh.PublicKey{{fixtureKey}})

	body := []byte{}
	a := authRequest{
		user:      testVector.User,
		method:    testVector.Method,
		uri:       testVector.URI,
		ts:        testVector.Time,
		nonce:     testVector.Nonce,
		bodyHash:  testVector.BodySHA256,
		sigBase64: armorStrip(readFixture(t, "testdata/ed25519.sig")),
		body:      body,
	}

	w := sendRequest(t, env, a)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %q)", w.Code, w.Body.String())
	}
	if got := w.Header().Get("X-Remote-User"); got != "agent" {
		t.Errorf("X-Remote-User = %q, want %q", got, "agent")
	}
}
