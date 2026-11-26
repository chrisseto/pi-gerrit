package main

import (
	"bytes"
	"testing"
)

// parseFixture reads and parses the fixture signature for <name>.
func parseFixture(t *testing.T, name string) *Signature {
	t.Helper()
	sig, err := ParseSignature(fixtureSignature(t, name))
	if err != nil {
		t.Fatalf("ParseSignature(%s): %v", name, err)
	}
	return sig
}

func TestParseSignatureFixtures(t *testing.T) {
	// every fixture must parse, and carry the key from the matching .pub
	for _, name := range []string{"ed25519", "ecdsa", "rsa"} {
		t.Run(name, func(t *testing.T) {
			sig := parseFixture(t, name)
			key := fixturePublicKey(t, name)
			if sig.Namespace != "gerrit-sshsig" {
				t.Errorf("namespace = %q, want %q", sig.Namespace, "gerrit-sshsig")
			}
			if sig.HashAlg != "sha512" && sig.HashAlg != "sha256" {
				t.Errorf("hash alg = %q, want sha256 or sha512", sig.HashAlg)
			}
			if len(sig.Sig.Blob) == 0 {
				t.Errorf("empty signature blob")
			}
			if !bytes.Equal(sig.PublicKey.Marshal(), key.Marshal()) {
				t.Errorf("public key does not match %s.pub", name)
			}
		})
	}
}

func TestVerifyFixtureAgainstMsg(t *testing.T) {
	msg := readFixture(t, "testdata/msg.txt")
	for _, name := range []string{"ed25519", "ecdsa", "rsa"} {
		t.Run(name, func(t *testing.T) {
			sig := parseFixture(t, name)
			if err := sig.Verify("gerrit-sshsig", msg); err != nil {
				t.Errorf("Verify(%s): %v, want nil", name, err)
			}
		})
	}
}

func TestWrongNamespaceFixtureFails(t *testing.T) {
	msg := readFixture(t, "testdata/msg.txt")
	sig := parseFixture(t, "ed25519-wrong-namespace")
	if err := sig.Verify("gerrit-sshsig", msg); err == nil {
		t.Errorf("Verify with wrong namespace succeeded, want error")
	}
	// sanity: it verifies under its own namespace
	if err := sig.Verify("wrong", msg); err != nil {
		t.Errorf("Verify(%q) = %v, want nil", "wrong", err)
	}
}

func TestVerifyRejectsTamperedMessage(t *testing.T) {
	msg := readFixture(t, "testdata/msg.txt")
	sig := parseFixture(t, "ed25519")
	tampered := make([]byte, len(msg))
	copy(tampered, msg)
	tampered[0] ^= 0x01
	if err := sig.Verify("gerrit-sshsig", tampered); err == nil {
		t.Errorf("Verify(tampered) succeeded, want error")
	}
}

func TestParseSignatureRejectsMalformedBlobs(t *testing.T) {
	valid := fixtureSignature(t, "ed25519")

	t.Run("truncated blob", func(t *testing.T) {
		if _, err := ParseSignature(valid[:len(valid)-5]); err == nil {
			t.Errorf("truncated blob parsed, want error")
		}
	})

	t.Run("bad magic", func(t *testing.T) {
		bad := make([]byte, len(valid))
		copy(bad, valid)
		bad[0] = 'X'
		if _, err := ParseSignature(bad); err == nil {
			t.Errorf("bad magic blob parsed, want error")
		}
	})

	t.Run("version 2", func(t *testing.T) {
		bad := make([]byte, len(valid))
		copy(bad, valid)
		bad[6], bad[7], bad[8], bad[9] = 0, 0, 0, 2
		if _, err := ParseSignature(bad); err == nil {
			t.Errorf("version 2 blob parsed, want error")
		}
	})

	t.Run("empty blob", func(t *testing.T) {
		if _, err := ParseSignature(nil); err == nil {
			t.Errorf("empty blob parsed, want error")
		}
	})

	t.Run("garbage base64-decoded data", func(t *testing.T) {
		if _, err := ParseSignature([]byte("not a blob at all")); err == nil {
			t.Errorf("garbage blob parsed, want error")
		}
	})
}

func TestVerifyRejectsUnsupportedHashAlg(t *testing.T) {
	msg := readFixture(t, "testdata/msg.txt")
	// take a valid parsed signature, force a bogus hash algorithm
	sig := parseFixture(t, "ed25519")
	original := sig.HashAlg
	sig.HashAlg = "md5"
	defer func() { sig.HashAlg = original }()
	if err := sig.Verify("gerrit-sshsig", msg); err == nil {
		t.Errorf("Verify with sha5/md5 hash alg succeeded, want error")
	}
}

func TestParseSignatureRejectsTrailingData(t *testing.T) {
	valid := fixtureSignature(t, "ed25519")
	if _, err := ParseSignature(append(append([]byte{}, valid...), 0x00)); err == nil {
		t.Errorf("blob with trailing byte parsed, want error")
	}
}
