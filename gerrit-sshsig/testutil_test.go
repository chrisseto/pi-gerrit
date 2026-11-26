package main

import (
	"encoding/base64"
	"os"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

// testutil.go-like helpers shared by the *_test.go files: fixture loading
// and armor stripping for the ssh-keygen interop fixtures.

// readFixture reads a testdata fixture.
func readFixture(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixture %s: %v", path, err)
	}
	return data
}

// armorStrip removes the BEGIN/END SSH SIGNATURE lines and any whitespace,
// returning the bare base64 string.
func armorStrip(sig []byte) string {
	var lines []string
	for _, line := range strings.Split(string(sig), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "-----BEGIN") || strings.HasPrefix(line, "-----END") {
			continue
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "")
}

// fixtureSignature loads testdata/<name>.sig, strips the armor, base64-decodes
// and returns the SSHSIG blob.
func fixtureSignature(t *testing.T, name string) []byte {
	t.Helper()
	raw := readFixture(t, "testdata/"+name+".sig")
	blob, err := base64.StdEncoding.DecodeString(armorStrip(raw))
	if err != nil {
		t.Fatalf("base64-decode fixture %s: %v", name, err)
	}
	return blob
}

// fixturePublicKey loads testdata/<name>.pub.
func fixturePublicKey(t *testing.T, name string) ssh.PublicKey {
	t.Helper()
	raw := readFixture(t, "testdata/"+name+".pub")
	key, _, _, _, err := ssh.ParseAuthorizedKey(raw)
	if err != nil {
		t.Fatalf("parse fixture %s: %v", name, err)
	}
	return key
}
