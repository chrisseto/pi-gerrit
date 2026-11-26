#!/usr/bin/env bash
# provision.sh — provision Gerrit agent accounts and their project access (idempotent).
#
#   setup <pubkey> [user]  create the agents group and account <user> (default: agent)
#                          with SSH key <pubkey> (a .pub file or the key text), add it
#                          to Service Users, and deny agents Read on All-Projects
#   grant <project>        let agents read, push for review, and forge author on <project>
#   revoke <project>       undo grant
#   verify <key> [user]    check SSH auth and project visibility as <user>, using the
#                          private key <key>
#
# Creates no credentials: the caller supplies the agent's public SSH key, which is also
# its REST credential (gerrit-sshsig). Rerunning setup with another key adds it.
# Expects `ssh -p $PORT $HOST` to reach Gerrit as an admin (via ssh config/agent). REST
# calls (ACLs can't be set over SSH) are signed with that user's SSH key for
# gerrit-sshsig, as the extension does; SIGNING_KEY overrides the key.
# Optional env: AGENT_NAME (default: <user>), AGENT_EMAIL (default: <user>@agents.$HOST).

set -euo pipefail

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# ── config ────────────────────────────────────────────────────────────
HOST="${HOST:-gerrit.home.seto.xyz}"
PORT="${PORT:-29418}"
HTTP_BASE="${HTTP_BASE:-http://$HOST}"
AGENTS_GROUP="${AGENTS_GROUP:-agents}"
DEFAULT_AGENT_USER=agent

# set_agent USER — validate USER and derive the account's name and (fake) email.
set_agent() {
    AGENT_USER="$1"
    # NB: the name is interpolated into remote gerrit commands; keep it shell-inert.
    [[ "$AGENT_USER" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || {
        echo "FATAL: invalid username '$AGENT_USER'" >&2; exit 1; }
    AGENT_NAME="${AGENT_NAME:-$AGENT_USER}"
    AGENT_EMAIL="${AGENT_EMAIL:-$AGENT_USER@agents.$HOST}"   # fake; never receives mail
}

# load_pubkey FILE|KEY — set AGENT_KEY_PUB to one validated OpenSSH public key line.
load_pubkey() {
    local arg="$1" line
    if [ -f "$arg" ]; then
        [ -r "$arg" ] || { echo "FATAL: cannot read $arg" >&2; exit 1; }
        line="$(grep -m1 -v '^[[:space:]]*\(#\|$\)' "$arg" || true)"
    else
        line="$arg"
    fi
    if [[ ! "$line" =~ ^(ssh-|ecdsa-|sk-) ]] ||
            ! ssh-keygen -l -f - <<< "$line" > /dev/null 2>&1; then
        echo "FATAL: not an OpenSSH public key: $arg" >&2; exit 1
    fi
    AGENT_KEY_PUB="$line"
}

SSH=(ssh -p "$PORT" -o BatchMode=yes -o StrictHostKeyChecking=accept-new)
SIG_NAMESPACE=gerrit-sshsig

# admin_init — admin SSH command, plus the REST signing identity: the SSH login user and
# the first existing IdentityFile from `ssh -G` (override with SIGNING_KEY), as PLAN.md §4.
admin_init() {
    ADMIN_SSH=("${SSH[@]}" "$HOST")
    local cfg f
    cfg="$("${SSH[@]}" -T -G "$HOST")"
    SIG_USER="$(awk '$1 == "user" { print $2; exit }' <<< "$cfg")"
    [[ "$SIG_USER" =~ ^[A-Za-z0-9._@-]{1,64}$ ]] || {
        echo "FATAL: bad SSH user '$SIG_USER' for $HOST" >&2; exit 1; }
    SIG_KEY="${SIGNING_KEY:-}"
    if [ -z "$SIG_KEY" ]; then
        while read -r f; do
            f="${f/#\~/$HOME}"
            # A .pub path signs through ssh-agent.
            if [ -r "$f" ]; then SIG_KEY="$f"; break; fi
            if [ -r "$f.pub" ]; then SIG_KEY="$f.pub"; break; fi
        done < <(awk '$1 == "identityfile" { print $2 }' <<< "$cfg")
    fi
    [ -r "$SIG_KEY" ] || { echo "FATAL: no readable signing key for $HOST; set SIGNING_KEY" >&2; exit 1; }
    # NB: signature headers go through a file, never argv.
    SIG_HEADERS="$(mktemp)"
    trap 'rm -f "$SIG_HEADERS"' EXIT
    chmod 600 "$SIG_HEADERS"
}

# signed_curl METHOD PATH BODY [CURL_ARGS...] — curl $HTTP_BASE/a/PATH signed per PLAN.md §2.
signed_curl() {
    local method="$1" uri="/a/$2" body="$3"; shift 3
    local time nonce body_sha sig
    time="$(date +%s)"
    nonce="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    body_sha="$(printf '%s' "$body" | sha256sum | cut -d' ' -f1)"
    # Seven lines, no trailing newline.
    sig="$(printf 'gerrit-sshsig-v1\n%s\n%s\n%s\n%s\n%s\n%s' \
            "$SIG_USER" "$method" "$uri" "$time" "$nonce" "$body_sha" |
        ssh-keygen -q -Y sign -n "$SIG_NAMESPACE" -f "$SIG_KEY" | grep -v '^-----' | tr -d '\n')"
    [ -n "$sig" ] || { echo "FATAL: signing with $SIG_KEY failed" >&2; exit 1; }
    printf '%s\n' "X-Gerrit-Sig-User: $SIG_USER" "X-Gerrit-Sig-Time: $time" \
        "X-Gerrit-Sig-Nonce: $nonce" "X-Gerrit-Sig-Body: $body_sha" "X-Gerrit-Sig: $sig" \
        > "$SIG_HEADERS"
    local args=(-X "$method" -H @"$SIG_HEADERS")
    [ -n "$body" ] && args+=(-H 'Content-Type: application/json' --data-binary "$body")
    curl "${args[@]}" "$@" "$HTTP_BASE$uri"
}

# rest METHOD PATH [JSON] — prints the body without Gerrit's `)]}'` prefix.
rest() {
    signed_curl "$1" "$2" "${3:-}" -fsS | tail -n +2
}

rest_status() {
    signed_curl GET "$1" "" -sS -o /dev/null -w '%{http_code}'
}

group_uuid() {
    "${ADMIN_SSH[@]}" gerrit ls-groups -v | awk -F'\t' -v g="$1" '$1 == g { print $2 }'
}

agents_uuid() {
    local uuid
    uuid="$(group_uuid "$AGENTS_GROUP")"
    [ -n "$uuid" ] || { echo "FATAL: group '$AGENTS_GROUP' missing; run setup" >&2; exit 1; }
    printf '%s' "$uuid"
}

# access_body add|remove UUID — the per-project grant as an AccessInput.
access_body() {
    jq -cn --arg op "$1" --arg g "$2" '
        {($op): {
            "refs/heads/*": {permissions: {
                read:        {rules: {($g): {action: "ALLOW"}}},
                forgeAuthor: {rules: {($g): {action: "ALLOW"}}}}},
            "refs/for/refs/heads/*": {permissions: {
                push:        {rules: {($g): {action: "ALLOW"}}}}}
        }}'
}

require_project() {
    "${ADMIN_SSH[@]}" gerrit ls-projects | grep -qFx "$1" || {
        echo "FATAL: project '$1' not found" >&2; exit 1; }
}

# ── commands ──────────────────────────────────────────────────────────
cmd_setup() {
    [ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: provision.sh setup <pubkey> [user]" >&2; exit 2; }
    load_pubkey "$1"
    set_agent "${2:-$DEFAULT_AGENT_USER}"
    admin_init

    echo "== Group: $AGENTS_GROUP"
    if [ -z "$(group_uuid "$AGENTS_GROUP")" ]; then
        "${ADMIN_SSH[@]}" gerrit create-group \
            --description "'Agent accounts; access granted per project'" "$AGENTS_GROUP"
        echo "    created"
    else
        echo "    exists"
    fi
    local uuid
    uuid="$(agents_uuid)"

    echo "== Account: $AGENT_USER <$AGENT_EMAIL>"
    case "$(rest_status "accounts/$AGENT_USER")" in
        404)
            # NB: key via stdin, never argv.
            "${ADMIN_SSH[@]}" gerrit create-account --group "$AGENTS_GROUP" \
                --full-name "'$AGENT_NAME'" --email "$AGENT_EMAIL" \
                --ssh-key - "$AGENT_USER" <<< "$AGENT_KEY_PUB"
            echo "    created"
            ;;
        200)
            if ! rest GET "accounts/$AGENT_USER/emails" |
                    jq -e --arg e "$AGENT_EMAIL" 'any(.[]; .email == $e)' > /dev/null; then
                # NB: admin-added emails skip verification.
                "${ADMIN_SSH[@]}" gerrit set-account --add-email "$AGENT_EMAIL" "$AGENT_USER"
            fi
            "${ADMIN_SSH[@]}" gerrit set-account --full-name "'$AGENT_NAME'" \
                --preferred-email "$AGENT_EMAIL" "$AGENT_USER"
            # Compare by key blob; comments may differ.
            if ! rest GET "accounts/$AGENT_USER/sshkeys" |
                    jq -e --arg k "$(awk '{print $2}' <<< "$AGENT_KEY_PUB")" \
                        'any(.[]; .encoded_key == $k)' > /dev/null; then
                # NB: key via stdin, never argv.
                "${ADMIN_SSH[@]}" gerrit set-account --add-ssh-key - "$AGENT_USER" <<< "$AGENT_KEY_PUB"
                echo "    added SSH key"
            fi
            "${ADMIN_SSH[@]}" gerrit set-members --add "$AGENT_USER" "$AGENTS_GROUP"
            echo "    updated"
            ;;
        *)
            echo "FATAL: account lookup failed" >&2; exit 1 ;;
    esac

    echo "== Service Users"
    if [ -n "$(group_uuid "Service Users")" ]; then
        "${ADMIN_SSH[@]}" gerrit set-members --add "$AGENT_USER" "'Service Users'"
        echo "    member"
    else
        echo "    WARNING: no 'Service Users' group; skipped" >&2
    fi

    echo "== All-Projects: deny $AGENTS_GROUP Read on refs/*"
    rest POST "projects/All-Projects/access" "$(jq -cn --arg g "$uuid" '
        {add: {"refs/*": {permissions: {read: {rules: {($g): {action: "DENY"}}}}}}}')" > /dev/null
    echo "    done"

    echo
    echo "Next: provision.sh grant <project>"
}

cmd_grant() {
    local project="${1:?usage: provision.sh grant <project>}"
    admin_init
    require_project "$project"
    rest POST "projects/$project/access" "$(access_body add "$(agents_uuid)")" > /dev/null
    echo "Granted $AGENTS_GROUP: Read + forgeAuthor on refs/heads/*, Push on refs/for/refs/heads/* ($project)"
}

cmd_revoke() {
    local project="${1:?usage: provision.sh revoke <project>}"
    admin_init
    require_project "$project"
    rest POST "projects/$project/access" "$(access_body remove "$(agents_uuid)")" > /dev/null
    echo "Revoked $AGENTS_GROUP access on $project"
}

cmd_verify() {
    [ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: provision.sh verify <key> [user]" >&2; exit 2; }
    local key="$1"
    [ -r "$key" ] || { echo "FATAL: cannot read private key $key" >&2; exit 1; }
    set_agent "${2:-$DEFAULT_AGENT_USER}"
    local agent_ssh=("${SSH[@]}" -o IdentitiesOnly=yes -i "$key" "$AGENT_USER@$HOST")
    echo "== SSH auth as $AGENT_USER"
    "${agent_ssh[@]}" gerrit query --format=JSON status:open limit:1 > /dev/null
    echo "    ok"
    echo "== Visible projects (should be exactly the granted ones)"
    "${agent_ssh[@]}" gerrit ls-projects | sed 's/^/    /'
}

case "${1:-}" in
    setup)  shift; cmd_setup "$@" ;;
    grant)  shift; cmd_grant "$@" ;;
    revoke) shift; cmd_revoke "$@" ;;
    verify) shift; cmd_verify "$@" ;;
    *)      usage ;;
esac
