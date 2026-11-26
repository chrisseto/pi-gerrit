#!/usr/bin/env bash
# gen.sh — regenerate the ssh-keygen interop fixtures in testdata/.
#
# Creates throwaway ed25519, ecdsa-p256 and rsa-3072 keys with ssh-keygen,
# signs testdata/msg.txt with each one (namespace gerrit-sshsig), plus one
# ed25519 signature with namespace "wrong", then deletes the private keys.
# The private keys must never be committed: this script removes them at the
# end, and they must never be written to a location that would be tracked.
#
# Usage: testdata/gen.sh   (run from anywhere; paths are relative to this script)
set -euo pipefail

dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$dir"

if [ ! -f msg.txt ]; then
    echo "gen.sh: msg.txt is missing; it must exist (and match the A2 test vector) before signing" >&2
    exit 1
fi

# throwaway keys (deleted at the end of this script)
ssh-keygen -q -N '' -C ed25519  -f ed25519.key -t ed25519
ssh-keygen -q -N '' -C ecdsa-p256 -f ecdsa.key -t ecdsa-sha2-nistp256
ssh-keygen -q -N '' -C rsa-3072  -f rsa.key -t rsa -b 3072

for name in ed25519 ecdsa rsa; do
    mv "${name}.key.pub" "${name}.pub"
    ssh-keygen -q -Y sign -n gerrit-sshsig -f "${name}.key" msg.txt >/dev/null
    mv msg.txt.sig "${name}.sig"
done

# one ed25519 signature with the wrong namespace (must NOT verify)
ssh-keygen -q -Y sign -n wrong -f ed25519.key msg.txt >/dev/null
mv msg.txt.sig ed25519-wrong-namespace.sig

# never commit private keys
rm -f ed25519.key ecdsa.key rsa.key

echo "gen.sh: wrote $(ls *.pub | tr '\n' ' ') and $(ls *.sig | tr '\n' ' ')"
