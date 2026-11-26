package main

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// SignedRequest is the canonical, verified view of an incoming signed request.
// Method is uppercase; URI is the path?query exactly as received in X-Forwarded-Uri.
type SignedRequest struct {
	User, Method, URI string // Method uppercase; URI = path?query exactly as in X-Forwarded-Uri
	Time              int64  // unix seconds
	Nonce             string // 32 lowercase hex chars
	BodySHA256        string // 64 lowercase hex chars
}

// BuildMessage renders the canonical message signed and verified by the
// gerrit-sshsig service: the seven lines of PLAN.md §2 joined by "\n",
// first line "gerrit-sshsig-v1", no trailing newline, time base-10.
func BuildMessage(r SignedRequest) []byte {
	return []byte(strings.Join([]string{
		"gerrit-sshsig-v1",
		r.User,
		r.Method,
		r.URI,
		strconv.FormatInt(r.Time, 10),
		r.Nonce,
		r.BodySHA256,
	}, "\n"))
}

var (
	userRe     = regexp.MustCompile(`^[A-Za-z0-9._@-]{1,64}$`)
	nonceRe    = regexp.MustCompile(`^[0-9a-f]{32}$`)
	bodyHashRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	methodRe   = regexp.MustCompile(`^[A-Z]{3,7}$`)
)

// ValidateFields rejects a SignedRequest whose fields are malformed, before
// any cryptography is attempted.
func ValidateFields(r SignedRequest) error {
	if !userRe.MatchString(r.User) {
		return fmt.Errorf("invalid user")
	}
	if !nonceRe.MatchString(r.Nonce) {
		return fmt.Errorf("invalid nonce")
	}
	if !bodyHashRe.MatchString(r.BodySHA256) {
		return fmt.Errorf("invalid body hash")
	}
	if !methodRe.MatchString(r.Method) {
		return fmt.Errorf("invalid method")
	}
	if !strings.HasPrefix(r.URI, "/a/") {
		return fmt.Errorf("invalid uri")
	}
	return nil
}
