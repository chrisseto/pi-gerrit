#!/usr/bin/env bash
# sign-curl.sh — sign a Gerrit REST request exactly as the pi extension does
# (PLAN.md §2 / §4; same message format, same ssh-keygen -Y sign invocation)
# and send it with curl. Used for the Part D acceptance checks and as the
# reference for C4.
#
# Usage: sign-curl.sh <user> <key> <METHOD> <url> [body-file]
#   <user>      Gerrit username to sign as (e.g. agent)
#   <key>       private key path for ssh-keygen -Y sign
#   <METHOD>    HTTP method, any case (uppercased by the script); must match ^[A-Z]{3,7}$
#   <url>       absolute URL, e.g. http://gerrit.home.seto.xyz/a/accounts/self
#               (the URI signed and sent is the path?query exactly as it
#               arrives in X-Forwarded-Uri: /a/accounts/self?o=...)
#   [body-file] optional file whose contents are sent as the request body
#               (empty body otherwise; the body hash is of the exact bytes)
#
# Never prints or logs the signature. Exit status is curl's (or 2 on usage,
# or 1 on local failure).
set -euo pipefail

usage() {
    cat >&2 <<'EOF'
Usage: sign-curl.sh <user> <key> <METHOD> <url> [body-file]
EOF
    exit 2
}

[ "$#" -ge 4 ] && [ "$#" -le 5 ] || usage
user="$1"; key="$2"; method="$3"; url="$4"; body_file="${5:-}"

method="$(printf '%s' "$method" | tr '[:lower:]' '[:upper:]')"
if [[ ! "$method" =~ ^[A-Z]{3,7}$ ]]; then
    echo "sign-curl.sh: method must match ^[A-Z]{3,7}$ (got $method)" >&2
    exit 2
fi

if [ ! -f "$key" ]; then
    echo "sign-curl.sh: key not found: $key" >&2
    exit 1
fi

# URI = path?query of the URL, as received in X-Forwarded-Uri.
case "$url" in
    *://*/*) ;;
    *) echo "sign-curl.sh: url must be absolute (scheme://host/path?query)" >&2; exit 2 ;;
esac
rest="${url#*://*}"      # strip scheme
rest="${rest#*/}"        # strip host[:port]
uri="/$rest"
case "$uri" in
    /a/*) ;;
    *) echo "sign-curl.sh: uri must start with /a/ (got $uri)" >&2; exit 2 ;;
esac

time="$(date +%s)"
# 16 random bytes, hex-encoded
nonce="$(od -A n -t x1 -N 16 /dev/urandom | tr -d ' \t\n')"

if [ -n "$body_file" ]; then
    [ -f "$body_file" ] || { echo "sign-curl.sh: body file not found: $body_file" >&2; exit 1; }
    body_sha256="$(sha256sum "$body_file" | cut -d' ' -f1)"
else
    body_sha256="$(printf '' | sha256sum | cut -d' ' -f1)"
fi

# canonical message: seven lines, no trailing newline
message="$(printf 'gerrit-sshsig-v1\n%s\n%s\n%s\n%s\n%s\n%s' "$user" "$method" "$uri" "$time" "$nonce" "$body_sha256")"

tmp_sig="$(mktemp)"
trap 'rm -f "$tmp_sig"' EXIT
printf '%s' "$message" | ssh-keygen -Y sign -n gerrit-sshsig -f "$key" > "$tmp_sig"

# strip the armor; the header carries the bare base64
signature="$(grep -v -E '^-----(BEGIN|END) ' "$tmp_sig" | tr -d '[:space:]')"

curl_args=(
    -sS --fail-with-body
    -X "$method"
    -H "X-Gerrit-Sig-User: $user"
    -H "X-Gerrit-Sig-Time: $time"
    -H "X-Gerrit-Sig-Nonce: $nonce"
    -H "X-Gerrit-Sig-Body: $body_sha256"
    -H "X-Gerrit-Sig: $signature"
)
if [ -n "$body_file" ]; then
    curl_args+=(
        -H "Content-Type: application/json"
        --data-binary "@$body_file"
    )
fi

curl "${curl_args[@]}" "$url"
