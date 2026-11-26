package main

import (
	"os"
	"strings"
	"testing"
)

// testVector is the fixed A2 test vector. testdata/msg.txt holds its exact bytes.
var testVector = SignedRequest{
	User:       "agent",
	Method:     "GET",
	URI:        "/a/accounts/self?o=DETAILED_LABELS",
	Time:       1700000000,
	Nonce:      "0123456789abcdef0123456789abcdef",
	BodySHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
}

// theSha256OfEmptyBody is the empty-body hash; used as the fixed vector's body hash.
const vectorMessage = `gerrit-sshsig-v1
agent
GET
/a/accounts/self?o=DETAILED_LABELS
1700000000
0123456789abcdef0123456789abcdef
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`

func TestBuildMessageMatchesVector(t *testing.T) {
	got := BuildMessage(testVector)
	if string(got) != vectorMessage {
		t.Errorf("BuildMessage(vector) =\n%q\nwant\n%q", got, vectorMessage)
	}

	fixture, err := os.ReadFile("testdata/msg.txt")
	if err != nil {
		t.Fatalf("read testdata/msg.txt: %v", err)
	}
	if string(fixture) != string(got) {
		t.Errorf("testdata/msg.txt =\n%q\nwant\n%q", fixture, got)
	}
}

func TestValidateFieldsAcceptsVector(t *testing.T) {
	if err := ValidateFields(testVector); err != nil {
		t.Errorf("ValidateFields(vector) = %v, want nil", err)
	}
}

func TestValidateFieldsRejectsBadField(t *testing.T) {
	cases := []struct {
		name    string
		mutate  func(SignedRequest) SignedRequest
		wantErr string
	}{
		{"user empty", func(r SignedRequest) SignedRequest { r.User = ""; return r }, "user"},
		{"user too long", func(r SignedRequest) SignedRequest { r.User = strings.Repeat("a", 65); return r }, "user"},
		{"user has space", func(r SignedRequest) SignedRequest { r.User = "bad user"; return r }, "user"},
		{"user has slash", func(r SignedRequest) SignedRequest { r.User = "bad/user"; return r }, "user"},
		{"user bad char", func(r SignedRequest) SignedRequest { r.User = "bad$user"; return r }, "user"},

		{"nonce short", func(r SignedRequest) SignedRequest { r.Nonce = "0123456789abcdef0123456789abcdef1"; return r }, "nonce"},
		{"nonce uppercase", func(r SignedRequest) SignedRequest { r.Nonce = "0123456789ABCDEF0123456789ABCDEF"; return r }, "nonce"},
		{"nonce non-hex", func(r SignedRequest) SignedRequest { r.Nonce = "0123456789abcdef0123456789abcdeg"; return r }, "nonce"},

		{"body hash short", func(r SignedRequest) SignedRequest { r.BodySHA256 = strings.Repeat("0", 63); return r }, "body hash"},
		{"body hash uppercase", func(r SignedRequest) SignedRequest { r.BodySHA256 = strings.Repeat("A", 64); return r }, "body hash"},
		{"body hash non-hex", func(r SignedRequest) SignedRequest { r.BodySHA256 = strings.Repeat("g", 64); return r }, "body hash"},

		{"method empty", func(r SignedRequest) SignedRequest { r.Method = ""; return r }, "method"},
		{"method lowercase", func(r SignedRequest) SignedRequest { r.Method = "get"; return r }, "method"},
		{"method too short", func(r SignedRequest) SignedRequest { r.Method = "GE"; return r }, "method"},
		{"method too long", func(r SignedRequest) SignedRequest { r.Method = "ABCDEFGH"; return r }, "method"},
		{"method digit", func(r SignedRequest) SignedRequest { r.Method = "G3T"; return r }, "method"},

		{"uri not /a/", func(r SignedRequest) SignedRequest { r.URI = "/b/accounts/self"; return r }, "uri"},
		{"uri missing tail", func(r SignedRequest) SignedRequest { r.URI = "/a"; return r }, "uri"},
		{"uri full URL", func(r SignedRequest) SignedRequest { r.URI = "http://evil/a/accounts"; return r }, "uri"},
		{"uri empty", func(r SignedRequest) SignedRequest { r.URI = ""; return r }, "uri"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := ValidateFields(tc.mutate(testVector)); err == nil {
				t.Errorf("ValidateFields(%s) = nil, want error mentioning %q", tc.name, tc.wantErr)
			} else if !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("ValidateFields(%s) = %q, want error mentioning %q", tc.name, err.Error(), tc.wantErr)
			}
		})
	}
}
