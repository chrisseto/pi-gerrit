package main

import (
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"fmt"

	"golang.org/x/crypto/ssh"
)

// Signature is a parsed SSHSIG blob (OpenSSH PROTOCOL.sshsig): the public
// key, namespace, hash algorithm and signature that make up a valid blob.
type Signature struct {
	PublicKey ssh.PublicKey
	Namespace string
	HashAlg   string // "sha256" or "sha512"
	Sig       *ssh.Signature
}

const sshsigMagic = "SSHSIG"

// readString reads one SSH string (uint32 big-endian length prefix + bytes).
func readString(rest []byte) ([]byte, []byte, error) {
	if len(rest) < 4 {
		return nil, nil, fmt.Errorf("ssh: sshsig string length missing (have %d bytes)", len(rest))
	}
	n := binary.BigEndian.Uint32(rest[:4])
	rest = rest[4:]
	if n > uint32(len(rest)) {
		return nil, nil, fmt.Errorf("ssh: sshsig string truncated (want %d bytes, have %d)", n, len(rest))
	}
	return rest[:n], rest[n:], nil
}

// writeString appends s to dst as an SSH string.
func writeString(dst []byte, s string) []byte {
	n := uint32(len(s))
	dst = append(dst, byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
	return append(dst, s...)
}

// ParseSignature parses the base64-decoded, armor-stripped SSHSIG blob.
// The blob layout is: 6 bytes "SSHSIG", uint32 version (1), then SSH strings
// publickey, namespace, reserved, hash_algorithm, signature.
func ParseSignature(blob []byte) (*Signature, error) {
	if len(blob) < len(sshsigMagic)+4 {
		return nil, fmt.Errorf("ssh: sshsig too short (%d bytes)", len(blob))
	}
	if string(blob[:len(sshsigMagic)]) != sshsigMagic {
		return nil, fmt.Errorf("ssh: bad sshsig magic")
	}
	version := binary.BigEndian.Uint32(blob[len(sshsigMagic) : len(sshsigMagic)+4])
	if version != 1 {
		return nil, fmt.Errorf("ssh: unsupported sshsig version %d", version)
	}
	rest := blob[len(sshsigMagic)+4:]

	pubKeyBlob, rest, err := readString(rest)
	if err != nil {
		return nil, err
	}
	publicKey, err := ssh.ParsePublicKey(pubKeyBlob)
	if err != nil {
		return nil, fmt.Errorf("ssh: sshsig: unparsable public key: %w", err)
	}

	namespaceBlob, rest, err := readString(rest)
	if err != nil {
		return nil, err
	}

	_, rest, err = readString(rest) // reserved (must be parseable; ignored)
	if err != nil {
		return nil, err
	}

	hashAlgBlob, rest, err := readString(rest)
	if err != nil {
		return nil, err
	}

	sigBlob, rest, err := readString(rest)
	if err != nil {
		return nil, err
	}
	if len(rest) != 0 {
		return nil, fmt.Errorf("ssh: sshsig has trailing data (%d bytes)", len(rest))
	}

	var sig ssh.Signature
	if err := ssh.Unmarshal(sigBlob, &sig); err != nil {
		return nil, fmt.Errorf("ssh: sshsig: unparsable signature: %w", err)
	}

	return &Signature{
		PublicKey: publicKey,
		Namespace: string(namespaceBlob),
		HashAlg:   string(hashAlgBlob),
		Sig:       &sig,
	}, nil
}

// Verify checks that the signature was made with namespace and covers msg.
// The signed data is "SSHSIG" + SSH strings namespace, reserved (empty),
// hash_algorithm and H(msg), as per OpenSSH PROTOCOL.sshsig.
func (s *Signature) Verify(namespace string, msg []byte) error {
	if s.Namespace != namespace {
		return fmt.Errorf("ssh: sshsig namespace mismatch (got %q, want %q)", s.Namespace, namespace)
	}

	var digest []byte
	switch s.HashAlg {
	case "sha256":
		d := sha256.Sum256(msg)
		digest = d[:]
	case "sha512":
		d := sha512.Sum512(msg)
		digest = d[:]
	default:
		return fmt.Errorf("ssh: sshsig unsupported hash algorithm %q", s.HashAlg)
	}

	signed := []byte(sshsigMagic)
	signed = writeString(signed, s.Namespace)
	signed = writeString(signed, "") // reserved (empty)
	signed = writeString(signed, s.HashAlg)
	signed = writeString(signed, string(digest))

	if err := s.PublicKey.Verify(signed, s.Sig); err != nil {
		return fmt.Errorf("ssh: sshsig verification failed: %w", err)
	}
	return nil
}
