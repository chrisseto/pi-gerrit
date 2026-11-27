# gerrit-sshsig

A small Go forwardAuth service that verifies signed Gerrit REST requests. Clients
sign every request (method, path and body bound into an SSHSIG signature, using
the same SSH key they push with); on success the service answers `200` with the
trusted `X-Remote-User` header, which is the only credential Gerrit trusts.
Every route is stripped of any client-supplied `X-Remote-User` first, so a
tailnet peer can neither replay nor alter a request.

## Build

```sh
CGO_ENABLED=0 go build -o /tmp/gerrit-sshsig .
```

The binary is never committed to the repo — the `.gitignore` here ignores
`/gerrit-sshsig`.

## Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--listen` | `127.0.0.1:8099` | address to listen on |
| `--gerrit-url` | *(required)* | internal URL of the Gerrit server (e.g. `http://127.0.0.1:8080`), no trailing slash |
| `--user-header` | `X-Remote-User` | header used to set the trusted username |
| `--namespace` | `gerrit-sshsig` | SSHSIG namespace used for verification |
| `--max-skew` | `60s` | maximum allowed absolute difference between request time and now |
| `--key-ttl` | `60s` | TTL for cached Gerrit SSH key lookups |
| `--max-body` | `10485760` | maximum request body size accepted |

## Endpoints

- `GET /healthz` → `200 ok`
- `POST /auth` (forwardAuth) → `200` + `X-Remote-User: <user>`, or `401`
  (body `unauthorized`); the failure reason is logged server-side (user, reason,
  remote — never the signature).

## Wire format

Request headers (sent by the client; passed through the Traefik route):

| Header | Meaning |
| --- | --- |
| `X-Gerrit-Sig-User` | Gerrit username |
| `X-Gerrit-Sig-Time` | unix seconds |
| `X-Gerrit-Sig-Nonce` | 16 random bytes, hex (32 chars) |
| `X-Gerrit-Sig-Body` | hex SHA-256 of the body (empty body → hash of `""`) |
| `X-Gerrit-Sig` | base64 of the SSHSIG blob (armor stripped) |

The signed message is `\n`-joined with namespace `gerrit-sshsig` (no trailing
newline; time base-10):

```
gerrit-sshsig-v1
<user>
<METHOD>
<path?query>           # exactly as received in X-Forwarded-Uri
<time>
<nonce>
<body sha256>
```

Sign with `ssh-keygen -Y sign -n gerrit-sshsig -f <key>` (message on stdin).
The service verifies: field shape, time skew (`|now − time| ≤ max-skew`), nonce
uniqueness, body hash, then the signature against one of the `<user>`'s
registered SSH keys (fetched from Gerrit's internal REST API, cached for
`--key-ttl`, refetched once on a miss) — success → `200` + the header, failure →
`401`.

## Files

- `deploy/traefik-dynamic.yml` — Traefik v3 file-provider config (middlewares and
  routers for the signed and human routes).
- `deploy/gerrit.config.snippet` — Gerrit config snippet (`auth.type = HTTP`,
  `httpHeader = X-Remote-User`, `httpd.listenUrl`, `gitBasicAuthPolicy` cleanup).
- `scripts/sign-curl.sh` — signs a request exactly as the extension does and
  sends it with curl; used for the checks below and as the reference for the
  extension's `lib/sign.ts`.

## Deploy order

The service is a small single-binary Go program; process supervision is up to the
operator. A NixOS module shipped by the flake in `../flake.nix` runs it as a
systemd service (`services.gerrit-sshsig`); alternatively build and run it by hand.

1. Build (`CGO_ENABLED=0 go build -o gerrit-sshsig .`), install the binary, and run it
   with `--gerrit-url http://127.0.0.1:8080`. Check `curl -s 127.0.0.1:8099/healthz`
   → `ok`.
2. Create `/etc/traefik/gerrit.htpasswd` for human logins.
3. Apply `deploy/traefik-dynamic.yml` (edit the `# CHANGE ME` lines first). Both
   routers strip `X-Remote-User`, and `/a/` with `X-Gerrit-Sig` goes through
   `sshsig-auth`.
4. Apply `deploy/gerrit.config.snippet` and restart Gerrit. Gerrit must listen only
   on `127.0.0.1:8080`, reachable only from Traefik and `gerrit-sshsig`. This step
   closes the old `/a/` hole, so do it last, once steps 1–3 work.
5. Run the operator checklist below.

## Operator checklist

The operator runs these after deploying. This service is not run by the
implementer against the real server.

1. `curl -u agent:wrong http://gerrit.home.seto.xyz/a/accounts/self` → `401`
2. `scripts/sign-curl.sh agent ~/scratch/gerrit_dev GET http://gerrit.home.seto.xyz/a/accounts/self`
   → JSON with `"username":"agent"`
3. Same with a key not registered on `agent` → `401`
4. Re-send the exact headers from step 2 → `401` (replay)
5. `curl -H 'X-Remote-User: agent' http://gerrit.home.seto.xyz/a/accounts/self`
   (unsigned) → `401`
6. Signed POST with a body changed after signing → `401`
7. Human login in the web UI still works
