# Plan: Pi Extension for Gerrit Code Review

**Directory:** `/home/chrisseto/scratch`
**VCS:** Jujutsu (`jj` 0.46.0) — per local policy, `git` is not used for VCS operations.
**Gerrit:** 3.15.0 at `gerrit.home.seto.xyz` (SSH 29418; HTTP 80 behind Traefik),
`auth.type = HTTP`. Reachable only over Tailscale, so plain HTTP is encrypted in transit.

**Credential model:** the agent's SSH key is its only credential.
- SSH: push (`jj gerrit upload`).
- REST: every request is signed with the same SSH key (`ssh-keygen -Y sign`).
  **`gerrit-sshsig`**, a Go `forwardAuth` service behind Traefik, verifies the signature
  against the account's SSH keys registered in Gerrit and sets the trusted username
  header. Removing the key in Gerrit revokes SSH and REST together. No tokens or
  passwords exist, and no secret crosses the network.
- Why REST at all: SSH `gerrit query` comment JSON has no comment `id`, so replies
  can't be threaded or resolved over SSH.

**Open security issue (step 1):** the proxy currently passes `/a/` straight to Gerrit, and
`auth.type = HTTP` trusts the `Authorization` username without checking the password —
any password authenticates as any user.

---

## 1. Goal and workflow

```
 local work done
      │
      ▼
┌─────────────┐   jj gerrit upload    ┌──────────────┐
│  SUBMIT     │ ────────────────────► │   WAITING    │  (watcher polls REST)
└─────────────┘                       └──────┬───────┘
                                             │ agent reads feedback via gerrit_status
                                             │ (watcher wakes only on lifecycle outcomes)
                                             ▼
┌──────────────────┐  address every comment  │
│   ADDRESSING     │ ◄───────────────────────┘
└────────┬─────────┘
         │ edits code, squashes fix into reviewed change
         ▼
┌──────────────┐  jj gerrit upload (same Change-Id → new patchset)
│  PUSH UPDATE │ ──────────────────────────────► back to WAITING
└────────┬─────┘
         │ REST review post: threaded reply per comment (+ resolve)
         ▼
┌──────────────┐
│   REPLY      │
└────────┬─────┘
         ▼
   stop when: approved, submitted, abandoned, timed out, or user aborts
```

State: `waiting → done | abandoned`. The watcher never pauses.

## 2. Request signing (`gerrit-sshsig`)

### Request routing
```
client ──► Traefik ──┬─ /a/* with X-Gerrit-Sig ─► strip-identity ─► forwardAuth(gerrit-sshsig) ─► Gerrit
                     └─ everything else ────────► strip-identity ─► basicAuth(headerField) ──────► Gerrit
gerrit-sshsig ──► Gerrit (internal URL, X-Remote-User: <claimed user>) — key lookup only
```

- Gerrit: `auth.httpHeader = X-Remote-User`. Gerrit's HTTP port is reachable only from
  Traefik and `gerrit-sshsig`.
- `strip-identity`: a `headers` middleware that sets `X-Remote-User: ""`, first on
  every route, so clients can't supply it.
- Human route: Traefik `basicAuth` with `headerField: X-Remote-User` (UI unchanged for
  humans).
- Signed route (higher priority): `PathPrefix(/a/) && HeaderRegexp(X-Gerrit-Sig, .+)` →
  `forwardAuth` with `authResponseHeaders: [X-Remote-User]` and `forwardBody: true`.

### Wire format
Request headers:
- `X-Gerrit-Sig-User` — Gerrit username
- `X-Gerrit-Sig-Time` — unix seconds
- `X-Gerrit-Sig-Nonce` — 16 random bytes, hex
- `X-Gerrit-Sig-Body` — hex SHA-256 of the body (empty body → hash of "")
- `X-Gerrit-Sig` — base64 of the SSHSIG blob (armor stripped)

Signed message (`\n`-joined, namespace `gerrit-sshsig`):
```
gerrit-sshsig-v1
<user>
<METHOD>
<path?query>          # as received in X-Forwarded-Uri
<time>
<nonce>
<body sha256>
```

### Verification (service)
1. All headers present; `|now − time| ≤ 60s`; nonce unseen within the window
   (in-memory set, expired by time).
2. Hash the forwarded body and compare with `X-Gerrit-Sig-Body`.
3. Keys for `<user>`: `GET <gerrit>/a/accounts/self/sshkeys` with
   `X-Remote-User: <user>` (direct to Gerrit, bypassing Traefik); strip `)]}'`; cache
   60s. On verification failure, refetch once (newly added key).
4. Parse the SSHSIG blob (magic, version 1, pubkey, namespace, reserved, hash alg
   sha256/sha512, signature); require the namespace to be `gerrit-sshsig` and the
   pubkey to be one of the user's keys; verify per the SSHSIG spec with
   `golang.org/x/crypto/ssh`.
5. Success → `200` + `X-Remote-User: <user>`. Failure → `401` with no detail;
   the reason is logged server-side.

Revocation delay is at most the cache TTL. Supported key types: whatever
`x/crypto/ssh` verifies (ed25519, ecdsa, rsa-sha2-*).

### Service shape
- `/home/chrisseto/scratch/gerrit-sshsig/` — Go module, single static binary
  (`CGO_ENABLED=0`), no runtime dependencies.
- Flags/env: `--listen`, `--gerrit-url` (internal), `--user-header` (`X-Remote-User`),
  `--namespace` (`gerrit-sshsig`), `--max-skew` (60s), `--key-ttl` (60s).
- Endpoints: `/auth` (forwardAuth), `/healthz`.
- Ships with a README containing the Traefik and Gerrit config snippets above.

## 3. jj facts (verified against jj 0.46.0 on this machine)
- `jj gerrit upload`: `-r <revset>` (includes mutable ancestors; default `@` if described,
  else `@-`), `-b/--remote-branch` (always passed; from `trunk()`), `--remote`,
  `--dry-run`, `--reviewer`, `--cc`, `--label`, `--topic`, `--hashtag`, `-m`,
  `--wip`/`--ready`, `--notify`, `--publish-comments`, `--deadline`, `-o`, `--trace`.
- Re-uploading the same `Change-Id` creates a **new patchset**.
- `jj config set --repo` works (writes `~/.config/jj/repos/<hash>/config.toml`). Repo
  setup sets:

  ```toml
  [templates]
  commit_trailers = '''
  if(
    !trailers.contains_key("Change-Id"),
    format_gerrit_change_id_trailer(self)
  )
  '''

  [gerrit]
  default-remote = "gerrit"
  ```
- jj's default `trunk()` alias only considers remotes `origin` and `upstream`, so with a
  remote named `gerrit` it resolves to `root()` (verified). Repo setup also sets
  `revset-aliases."trunk()" = "<head>@gerrit"`, where `<head>` comes from
  `GET projects/<project>/HEAD`.
- `jj log -r <rev> --no-graph -T 'format_gerrit_change_id_trailer(self)'` prints the
  exact trailer jj would add (`Change-Id: I…6a6a6964`); re-adding a missing trailer
  appends this to the description (verified).
- Agent identity is **not** put in repo config (the user's own commits would become
  the agent's). The extension passes `--config user.name=… --config user.email=…` on its
  own jj calls. `jj metaedit --force-rewrite -r <rev>` makes the agent the committer
  without other changes, so `forgeCommitter` is never needed; the author stays the
  human (`forgeAuthor`, granted per project).
- `git.colocate = true`, `ui.editor = "false"`: every call is non-interactive
  (`--no-pager`; never `jj config edit`); squash always passes
  `--use-destination-message`.

## 4. Gerrit REST usage (through Traefik, signed)

Base `http://<host>/a/`; strip `)]}'` from every response.
- identity: `GET accounts/self` → agent `name` + preferred `email` for jj `--config`
- lookup: `GET changes/?q=change:<I…>&o=ALL_REVISIONS` (index can be stale; fallback:
  parse `http://…/c/…/+/NNN` from jj output)
- detail: `GET changes/<n>?o=DETAILED_LABELS&o=ALL_REVISIONS&o=MESSAGES`
- comments: `GET changes/<n>/comments` — each has `id`, `patch_set`, `in_reply_to`,
  `unresolved`
- reply: `POST changes/<n>/revisions/<sha>/review` with ReviewInput
  `{ message?, notify?, comments: { "<path>": [{ line?, side?, message, in_reply_to, unresolved }] } }`.
  `comments` is path-keyed; `unresolved` is always sent (omitting it inherits the
  parent's value); `labels` unset unless the user explicitly authorizes a vote.
- **3.15 rule (unverified):** `in_reply_to` must reference a comment on the same
  patchset — group replies per patchset.

Signing (extension): build the §2 message, run `ssh-keygen -Y sign -n gerrit-sshsig -f
<key>` with the message on stdin, strip the armor, base64 the blob. `<key>` defaults to
the first `identityfile` from `ssh -G <host>` (machine ssh config); if the key is in
ssh-agent, the public key path works.

## 5. pi extension API (verified against pi 1.4.0 docs + checked examples)
- Factory `export default function (pi: ExtensionAPI)`; load via
  `pi --extension /home/chrisseto/scratch/extensions/gerrit-review/index.ts` (jiti).
- `import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"`;
  `import { Type } from "typebox"` (local `package.json` + `npm install`).
- `pi.registerTool({ name, description, parameters, execute(toolCallId, params, signal,
  onUpdate, ctx) })`, `pi.registerCommand("gerrit", { description, handler })`.
- State: `pi.appendEntry("gerrit_review", state)`; reconstruct from
  `ctx.sessionManager.getBranch()` on `session_start`.
- Wake: `pi.sendUserMessage(msg)` when `ctx.isIdle()`, else
  `{ deliverAs: "followUp" }` (the plain call throws while streaming).
- No timers in the factory; start on `session_start`, stop on `session_shutdown`.
  Guard TUI-only UI with `ctx.hasUI`.

## 6. Layout

```
/home/chrisseto/scratch/
├── gerrit-sshsig/                # Go forwardAuth service (Part A)
│   ├── main.go  message.go  sshsig.go  keys.go  replay.go  handler.go  *_test.go
│   ├── testdata/                 # gen.sh, msg.txt, *.pub, *.sig
│   ├── deploy/                   # traefik-dynamic.yml, gerrit.config.snippet, gerrit-sshsig.service
│   ├── scripts/sign-curl.sh
│   └── README.md
└── extensions/gerrit-review/     # pi extension (Parts B–C)
    ├── index.ts                  # registers tools, commands, lifecycle handlers
    ├── config.json               # optional settings overrides (§11)
    ├── lib/
    │   ├── exec.ts               # injectable process runner
    │   ├── config.ts             # remote URL, signing key, settings
    │   ├── sign.ts               # §2 message + ssh-keygen -Y sign
    │   ├── gerrit-api.ts         # signed REST client + types (§4)
    │   ├── setup.ts              # per-repo jj config
    │   ├── jj.ts                 # jj wrappers
    │   ├── state.ts              # tracked-change model + persistence
    │   ├── wait.ts               # watcher
    │   ├── reply.ts              # reply grouping
    │   └── tools/                # status.ts, submit.ts, push-update.ts, reply.ts
    ├── tests/                    # *.test.ts, gerrit-mock.ts
    ├── package.json  tsconfig.json  README.md
```

## 7. Tool surface (model-facing)

Every tool starts with a repo-context guard: refuse when `ctx.cwd` is not the tracked
state's `repoRoot`.

| Tool | Args | Behavior |
|---|---|---|
| `gerrit_submit` | `revision?` (default `@` if described, else `@-`), `topic?`, `reviewers?[]`, `wip?` | Repo setup; `jj git fetch --remote gerrit`; fail if `trunk()` is `root()` or `trunk()..<rev>` holds more than `<rev>`; re-add a missing `Change-Id`; `jj metaedit --force-rewrite` if the committer isn't the agent; dry-run, then real upload; look up by `Change-Id`; persist state with `lastPatchset` + SHA from the lookup; start the watcher with a fresh deadline; return URL + patchset. Never waits. |
| `gerrit_status` | — | Read-only: status, current patchset, Code-Review/Verified labels, WIP, `unresolved_comment_count`, watcher state, comments as `{id, path, line, side, patch_set, author, message, unresolved}`. |
| `gerrit_push_update` | — | Fail with `conflict` on jj conflicts. `@` is the tracked change → upload as-is; non-empty child → `jj squash --from @ --into <tracked> --use-destination-message`; empty child → fail ("no fix"); else fail. Upload; verify the patchset advanced (2–3 polls, ~2s backoff); report `verified`/`unverified`/`conflict`; record patchset → SHA. |
| `gerrit_reply` | `replies: [{ commentId, message, unresolved? }], summary?` | Group by the parent's `patch_set`; resolve patchset → SHA via a fresh fetch; one review POST per group (`unresolved` defaults to `false`); `summary` + `notify` on the newest patchset only. |

Loop protocol (in tool descriptions, visible only while a gerrit state is active):

> (1) `gerrit_status`, (2) fix the code, (3) run tests/build, (4) `gerrit_push_update`,
> (5) `gerrit_reply` for every addressed thread, (6) stop and tell the user. Stop on
> approved/done/abandoned/timeout/user abort. Never abandon or `--submit` without
> explicit user approval.

## 8. Commands (user-facing)

- `/gerrit setup` — repo setup; shows result.
- `/gerrit status` — current tracked change.
- `/gerrit submit [revset]` — wrapper for the tool.
- `/gerrit config` — host/port/user/branch/remote, signing key path, agent identity,
  defaults.
- `/gerrit wip off|on` — upload with `--ready`/`--wip`.
- `/gerrit watch on|off|status` — `on` resets the deadline and `lastNotified`.

## 9. Waiting design

- Polling in the extension runtime while `status = waiting` and `watch.enabled`; never a
  blocking tool.
- Outcomes per poll:
  - `approved` — `Code-Review ≥ approveAt` from a non-owner, no negative Code-Review,
    not WIP, `unresolved_comment_count === 0`.
  - `done` (MERGED) / `abandoned` (ABANDONED) → set status, stop.
  - `timeout` — past `watch.deadlineAt` → `watch.enabled = false`, stop.
- Wake when the outcome is non-null and ≠ persisted `lastNotified`; persist it. When no
  outcome holds, persist `lastNotified = null`. try/catch around delivery.
- `session_start`: reconstruct from the latest entry (cancel stale timers first); don't
  re-arm `done`/`abandoned`/disabled.

## 10. State model

```ts
interface GerritChangeState {
  changeId: string;        // "I<40 hex>" (Gerrit)
  jjChangeId: string;      // jj change id of the tracked change; stable across rewrites
  number: number;
  url: string;
  remote: string;
  repoRoot: string;
  branch: string;          // from trunk()
  revisionShaByPatchset: Record<number, string>;
  lastPatchset: number;
  status: "waiting" | "done" | "abandoned";
  wip: boolean;
  watch: { enabled: boolean; deadlineAt: string };
  lastNotified: "approved" | "done" | "abandoned" | "timeout" | null;
  updatedAt: string;
}
```

One tracked change per session; `gerrit_submit` for a different `Change-Id` replaces it.

## 11. Configuration

| Setting | Source | Default |
|---|---|---|
| `host` / `port` / `user` | `gerrit` remote URL (`ssh://user@host:port/project`) | — (required) |
| `httpBase` | extension config | `http://<host>` |
| `signingKey` | extension config | first `identityfile` from `ssh -G <host>` |
| agent name / email | `GET accounts/self` | — |
| `branch` | jj `trunk()` | — |
| `remote` | `gerrit.default-remote` (repo config) | `gerrit` |
| `pollSeconds` / `timeoutMinutes` / `approveAt` | extension config | `60` / `240` / `2` |

## 12. Risks & decisions

1. **Transport** — HTTP only crosses Tailscale (WireGuard-encrypted). Signatures still
   bind method, path, and body, so a tailnet peer can't replay or alter requests.
2. **Clock skew** — ±60s; the extension reports a `401` as "check clock / key
   registration".
3. **Header trust** — Gerrit trusts `X-Remote-User`. The Gerrit port must be
   unreachable except from Traefik and `gerrit-sshsig`, and every route strips the
   header. Step 10 tests a spoofed header.
4. **Key lookup as the claimed user** — the service impersonates `<user>` only to read
   that user's own keys, directly on the internal port.
5. **Change identity** — never parse jj's human output; URL fallback for a stale index.
6. **Provenance** — fake agent identities (`<name>@agents.<host>`); agent is committer
   and uploader; human stays author.
7. **Squash / upload rules** — the four `@` cases (§7); refuse unpushed ancestors.
8. **WIP** — never approves; not a wake.
9. **Child processes** — pass `ctx.signal` to every `jj`/`ssh-keygen`/`fetch`.
10. **Non-goals** — no auto-submit/abandon, no git, no drafts, no self-votes, no
    cross-project queries.


## 13. Build steps

Written for the implementer. Do the steps in order; each ends with commands that must
pass before moving on. §2–§12 are the spec; a step that conflicts with them is a bug in
this section — stop and ask instead of guessing.

**Out of scope for the implementer** (done by the operator or already written):
`provision.sh` (done), deploying Traefik/Gerrit config, closing the
current `/a/` hole, running anything against the real server except where a step says so.

### Conventions
- **Go** (`gerrit-sshsig/`): `go 1.24` in `go.mod`; only dependency
  `golang.org/x/crypto`. Standard library everywhere else (`net/http`, `log/slog`,
  `flag`). `gofmt`, `go vet ./...` clean. Tests: `go test ./...`.
- **TypeScript** (`extensions/gerrit-review/`): Node 24 runs `.ts` directly (type
  stripping), so use **erasable syntax only** — no `enum`, no `namespace`, no
  constructor parameter properties. Relative imports include the `.ts` extension.
  Tests: `node --test 'tests/**/*.test.ts'`, using `node:test` + `node:assert/strict`.
  Runtime dependency: `typebox` only.
- **Process execution** (extension): every `jj`, `ssh` and `ssh-keygen` call goes
  through one injectable function (step 12) so tests can fake it. Never use a shell;
  pass argv arrays. Pass `signal` through.
- **Secrets**: never log a signature, private key path contents, or the
  `X-Gerrit-Sig` header.
- **Errors** shown to the model are one line: what failed + what to do next.

---

### Part A — `gerrit-sshsig` (Go service)

All files under `/home/chrisseto/scratch/gerrit-sshsig/`.

**A1. Module skeleton.**
- `go.mod` (`module gerrit-sshsig`), `main.go` with flags and two routes.
- Flags (all with defaults): `--listen 127.0.0.1:8099`, `--gerrit-url` (required, e.g.
  `http://127.0.0.1:8080`, no trailing slash), `--user-header X-Remote-User`,
  `--namespace gerrit-sshsig`, `--max-skew 60s`, `--key-ttl 60s`,
  `--max-body 10485760`.
- `GET /healthz` → `200 ok`. `/auth` → placeholder `401` for now.
- Graceful shutdown on SIGINT/SIGTERM (`http.Server.Shutdown`, 5s timeout).
- Done: `CGO_ENABLED=0 go build -o gerrit-sshsig . && ./gerrit-sshsig --gerrit-url
  http://x & curl -s localhost:8099/healthz` prints `ok`; missing `--gerrit-url` exits
  non-zero with a usage message.

**A2. `message.go` — canonical message.**
```go
type SignedRequest struct {
    User, Method, URI string // Method uppercase; URI = path?query exactly as in X-Forwarded-Uri
    Time       int64         // unix seconds
    Nonce      string        // 32 lowercase hex chars
    BodySHA256 string        // 64 lowercase hex chars
}
func BuildMessage(r SignedRequest) []byte
```
- Output: the seven lines of §2 joined by `\n`, first line `gerrit-sshsig-v1`, **no
  trailing newline**. Time formatted base-10.
- `func ValidateFields(r SignedRequest) error`: user matches `^[A-Za-z0-9._@-]{1,64}$`;
  nonce matches `^[0-9a-f]{32}$`; body hash matches `^[0-9a-f]{64}$`; method matches
  `^[A-Z]{3,7}$`; URI starts with `/a/`.
- Done: `message_test.go` asserts exact bytes for one fixed input and rejects each bad
  field.

**A3. `sshsig.go` — SSHSIG parse + verify** (spec: OpenSSH `PROTOCOL.sshsig`).
```go
type Signature struct {
    PublicKey ssh.PublicKey
    Namespace string
    HashAlg   string          // "sha256" or "sha512"
    Sig       *ssh.Signature
}
func ParseSignature(blob []byte) (*Signature, error)       // blob = base64-decoded, armor already removed
func (s *Signature) Verify(namespace string, msg []byte) error
```
- Blob layout: 6 bytes `SSHSIG`, uint32 version (must be 1), then SSH strings:
  publickey, namespace, reserved, hash_algorithm, signature. Use `ssh.ParsePublicKey`
  for the key and `ssh.Unmarshal` into `struct{ Format string; Blob []byte; Rest []byte
  `ssh:"rest"` }` for the signature.
- Verify: reject namespace mismatch and hash algorithms other than sha256/sha512.
  Signed data = `SSHSIG` (6 bytes) + SSH strings namespace, reserved (empty),
  hash_algorithm, H(msg). Call `s.PublicKey.Verify(signedData, s.Sig)`.
- Fixtures: `testdata/msg.txt` holds the exact bytes of the A2 test vector (no
  trailing newline). `testdata/gen.sh` (committed, run manually) creates ed25519,
  ecdsa-p256 and rsa-3072 keys with `ssh-keygen -q -N ''`, and for each runs
  `ssh-keygen -Y sign -n gerrit-sshsig -f <key> testdata/msg.txt`, plus one ed25519
  signature with namespace `wrong`. Commit the `.pub` files, the `.sig` files and
  `msg.txt`; the script deletes the private keys at the end — never commit them.
- Done: `sshsig_test.go` — every fixture verifies against `msg.txt`; the `wrong`
  namespace fixture fails; a one-byte change to the message fails; truncated blob,
  bad magic and version 2 all return errors without panicking.

**A4. `keys.go` — user key lookup.**
```go
type KeySource interface {
    Keys(ctx context.Context, user string, refresh bool) ([]ssh.PublicKey, error)
}
type GerritKeys struct {
    BaseURL    string        // --gerrit-url
    UserHeader string        // --user-header
    TTL        time.Duration
    Client     *http.Client  // 5s timeout
    Now        func() time.Time
    // unexported: mutex + map[user]{keys, fetchedAt}
}
```
- Request: `GET {BaseURL}/a/accounts/self/sshkeys` with header `{UserHeader}: {user}`
  and `Accept: application/json`.
- Response: strip the first line (`)]}'`), decode `[]struct{ SSHPublicKey string
  `json:"ssh_public_key"`; Valid bool `json:"valid"` }`, parse each with
  `ssh.ParseAuthorizedKey`, skip invalid or unparsable entries.
- Cache per user for `TTL`; `refresh=true` bypasses the cache. Non-200 → error, and
  nothing is cached.
- Done: `keys_test.go` with `httptest.Server`: parses through the prefix; header sent;
  second call within TTL doesn't hit the server; `refresh=true` does; after TTL (fake
  `Now`) it refetches; 500 → error.

**A5. `replay.go` — replay guard.**
```go
type ReplayGuard struct {
    MaxSkew time.Duration
    Now     func() time.Time
    // unexported: mutex + map[string]int64 (key "user:nonce" → expiry unix)
}
func (g *ReplayGuard) CheckTime(ts int64) error        // |now − ts| > MaxSkew → error
func (g *ReplayGuard) Consume(user, nonce string, ts int64) error  // seen → error; else record with expiry ts+MaxSkew
```
- Every call to `Consume` first deletes entries whose expiry is before now.
- Done: `replay_test.go` — stale and future timestamps rejected; first use passes,
  second fails; entries vanish after expiry (fake `Now`).

**A6. `handler.go` — `/auth`.**
```go
type AuthConfig struct { Namespace, UserHeader string; MaxBody int64 }
func NewAuthHandler(cfg AuthConfig, keys KeySource, guard *ReplayGuard, log *slog.Logger) http.Handler
```
Accept any method. In order, any failure → `401` with body `unauthorized` and a
`log.Warn` carrying `user`, `reason`, `remote` (never the signature):
1. Read `X-Forwarded-Method`, `X-Forwarded-Uri`, `X-Gerrit-Sig-User`,
   `X-Gerrit-Sig-Time`, `X-Gerrit-Sig-Nonce`, `X-Gerrit-Sig-Body`, `X-Gerrit-Sig`;
   all required. Build `SignedRequest`; `ValidateFields`.
2. `guard.CheckTime`.
3. Read the body with `http.MaxBytesReader(MaxBody)`; hex SHA-256 must equal
   `X-Gerrit-Sig-Body`.
4. Base64-decode `X-Gerrit-Sig` (std encoding); `ParseSignature`.
5. `keys.Keys(user, false)`; the signature's public key must equal one of them
   (`bytes.Equal(a.Marshal(), b.Marshal())`). If not found, retry once with
   `refresh=true`.
6. `sig.Verify(Namespace, BuildMessage(req))`.
7. `guard.Consume(user, nonce, time)` — only after the signature verified.
8. Success: `200`, header `{UserHeader}: {user}`, empty body; `log.Info` with user,
   method, uri.
- Wire it into `main.go` (replace the A1 placeholder).
- Test helper `signSSHSIG(signer ssh.Signer, namespace string, msg []byte) []byte` in
  `handler_test.go` builds a blob per A3 so tests don't need `ssh-keygen`.
- Done: `handler_test.go` with a fake `KeySource` — valid request → 200 + header; one
  test per failure: missing header, bad field, skewed time, body mismatch, garbage
  signature, wrong namespace, key not registered (and verify the refresh retry was
  attempted), tampered URI, replayed nonce. Plus one interop test: send the A2 test
  vector's fields as headers with the `ssh-keygen`-made ed25519 `.sig` (armor
  stripped), a fake clock set to the vector's time, and a fake `KeySource` returning
  the fixture `.pub` → 200.

**A7. Deploy artifacts** (files only; the operator applies them).
- `deploy/traefik-dynamic.yml` — Traefik v3 file-provider config:
  - middlewares: `strip-identity` (`headers.customRequestHeaders: {X-Remote-User: ""}`),
    `human-auth` (`basicAuth: {usersFile: /etc/traefik/gerrit.htpasswd, headerField:
    X-Remote-User, removeHeader: true}`), `sshsig-auth` (`forwardAuth: {address:
    http://127.0.0.1:8099/auth, authResponseHeaders: [X-Remote-User], forwardBody: true,
    maxBodySize: 10485760}`);
  - routers: `gerrit-signed` (rule ``Host(`gerrit.home.seto.xyz`) &&
    PathPrefix(`/a/`) && HeaderRegexp(`X-Gerrit-Sig`, `.+`)``, priority 100,
    middlewares `[strip-identity, sshsig-auth]`) and `gerrit` (rule
    ``Host(`gerrit.home.seto.xyz`)``, priority 1, middlewares `[strip-identity,
    human-auth]`), both to service `gerrit` (`http://127.0.0.1:8080`).
  - Mark host, ports and file paths with `# CHANGE ME` comments.
- `deploy/gerrit.config.snippet` — `[auth] type = HTTP`, `httpHeader = X-Remote-User`;
  `[httpd] listenUrl = proxy-http://127.0.0.1:8080/`; a comment to remove
  `gitBasicAuthPolicy`.
- `deploy/gerrit-sshsig.service` — systemd unit: `DynamicUser=yes`,
  `ExecStart=/usr/local/bin/gerrit-sshsig --gerrit-url http://127.0.0.1:8080`,
  `Restart=on-failure`, `NoNewPrivileges=yes`, `ProtectSystem=strict`.
- `README.md` — what it does (one paragraph), build command, flags table, the §2 wire
  format, deploy order, and the operator checklist from Part D.
- `scripts/sign-curl.sh <user> <key> <METHOD> <url> [body-file]` — signs a request
  exactly as the extension will (same message format, `ssh-keygen -Y sign`) and runs
  `curl` with the five headers. Used for the Part D checks and as a reference for C4.
- Done: `traefik-dynamic.yml` parses (`python3 -c 'import yaml,sys;
  yaml.safe_load(open(sys.argv[1]))' deploy/traefik-dynamic.yml`); `bash -n
  scripts/sign-curl.sh`; README build command works from a clean checkout.

---

### Part B — extension scaffold

All files under `/home/chrisseto/scratch/extensions/gerrit-review/`.

**B1. Package + empty extension.**
- `package.json`: `"type": "module"`, dependency `typebox`, devDependency
  `@earendil-works/pi-coding-agent`, script `"test": "node --test 'tests/**/*.test.ts'"`.
- `tsconfig.json` for editor support only: `"module": "nodenext"`, `"strict": true`,
  `"noEmit": true`, `"allowImportingTsExtensions": true`,
  `"erasableSyntaxOnly": true`.
- `index.ts`: default-export factory that registers `/gerrit` with a handler replying
  `gerrit-review loaded`.
- Done: `npm install`; `npx tsc -p .` has no errors; `pi --extension
  /home/chrisseto/scratch/extensions/gerrit-review/index.ts` starts and `/gerrit`
  replies.

**B2. `lib/exec.ts`.**
```ts
export interface ExecResult { code: number; stdout: string; stderr: string }
export interface ExecOptions { cwd?: string; input?: string; env?: Record<string, string>; signal?: AbortSignal }
export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>
export const exec: Exec   // child_process.spawn, no shell; resolves (never rejects) on non-zero exit
export class CommandError extends Error { constructor(cmd: string, args: string[], r: ExecResult) }
export async function run(execFn: Exec, cmd: string, args: string[], opts?: ExecOptions): Promise<string> // throws CommandError on non-zero; returns stdout
```
- `CommandError.message` = `<cmd> <first arg> failed (exit N): <last stderr line>`.
- Done: `tests/exec.test.ts` — runs `node -e` for stdout, stdin echo, non-zero exit,
  and abort via `AbortController`.

**B3. `lib/config.ts`.**
```ts
export interface RemoteInfo { user: string; host: string; port: number; project: string }
export function parseRemoteUrl(url: string): RemoteInfo
export interface Settings { httpBase: string; signingKey: string; pollSeconds: number; timeoutMinutes: number; approveAt: number }
export async function remoteUrl(execFn: Exec, repoRoot: string): Promise<string>        // from `jj git remote list`, remote "gerrit"
export async function findSigningKey(execFn: Exec, r: RemoteInfo): Promise<string>     // `ssh -G -p <port> <user>@<host>`
export async function loadSettings(r: RemoteInfo, execFn: Exec, file?: string): Promise<Settings>
```
- `parseRemoteUrl` accepts only `ssh://user@host[:port]/project[.git]` (port default
  29418; strip `.git` and leading `/`). Anything else throws `"gerrit remote must be
  ssh://user@host:port/project"`.
- `remoteUrl`: parse lines of `jj --no-pager git remote list` (`<name> <url>`); missing
  `gerrit` throws `"no 'gerrit' remote; run: jj git remote add gerrit ssh://…"`.
- `findSigningKey`: first `identityfile` line from `ssh -G` whose path (with `~`
  expanded) exists; if only `<path>.pub` exists, return that (ssh-agent case). None →
  throw.
- `loadSettings`: defaults from §11; overrides from the optional JSON file
  `<extension dir>/config.json` (keys as in `Settings`). `httpBase` default
  `http://<host>`.
- Done: `tests/config.test.ts` — URL variants (with/without port, `.git`, bad scheme,
  missing user), remote list parsing, `ssh -G` parsing with a fake `Exec` and temp
  files, settings override.

---

### Part C — extension features

**C1. `lib/sign.ts`.**
```ts
export const NAMESPACE = "gerrit-sshsig"
export function buildMessage(r: { user: string; method: string; uri: string; time: number; nonce: string; bodySha256: string }): string
export async function signHeaders(execFn: Exec, keyPath: string, req: { user: string; method: string; uri: string; body?: string }, now?: () => number): Promise<Record<string, string>>
```
- `buildMessage` must produce byte-identical output to Go `BuildMessage` (A2).
- `signHeaders`: time = `Math.floor(now()/1000)`; nonce = 16 random bytes hex
  (`crypto.randomBytes`); body hash = SHA-256 hex of the UTF-8 body (`""` if none); run
  `ssh-keygen -Y sign -n gerrit-sshsig -f <keyPath>` with the message on stdin; take
  stdout, drop the `-----BEGIN/END SSH SIGNATURE-----` lines, join the rest without
  whitespace. Return the five `X-Gerrit-Sig*` headers.
- Done: `tests/sign.test.ts` — message bytes match the A2 test vector; real
  round-trip: generate a temp ed25519 key with `ssh-keygen`, sign, then re-armor and
  check with `ssh-keygen -Y check-novalidate -n gerrit-sshsig -s <sigfile> < msg`.

**C2. `lib/gerrit-api.ts` — transport.**
```ts
export class GerritHttpError extends Error { status: number }
export class GerritApi {
  constructor(o: { httpBase: string; user: string; signingKey: string; exec: Exec; fetch?: typeof fetch; signal?: AbortSignal })
  request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T>
}
```
- `path` excludes `/a/`; the URI signed and sent is exactly `"/a/" + path` (build the
  URL as `httpBase + uri` — no `URL` object normalization). JSON-encode `body` once and
  sign and send that same string, with `Content-Type: application/json`.
- Response: strip the first line if it is `)]}'`, then `JSON.parse` (empty body →
  `undefined`).
- `401` → `GerritHttpError("REST signature rejected — check the clock, signing key,
  and that the key is registered for <user>")`; other non-2xx → status + first 200
  chars of the body.
- Done: `tests/gerrit-api.test.ts` against a `node:http` server: XSSI stripped; all five
  headers present; `X-Forwarded-Uri`-style path matches what was signed; body hash
  matches the received body; 401 message.

**C3. `lib/gerrit-api.ts` — endpoints + types.**
- Methods: `self()`, `projectHead(project)` (`GET projects/<enc project>/HEAD` →
  `"refs/heads/main"` → return `"main"`), `lookup(changeId)` (§4; returns the first
  result or `undefined`), `detail(n)`, `comments(n)`, `review(n, sha, input)`.
- Minimal types copied from Gerrit's REST docs: `AccountInfo` (`_account_id`, `name`,
  `email?`, `username?`), `ChangeInfo` (`_number`, `id`, `change_id`, `project`,
  `branch`, `status`, `work_in_progress?`, `owner`, `current_revision?`, `revisions?`,
  `labels?`, `messages?`, `unresolved_comment_count?`), `RevisionInfo` (`_number`),
  `LabelInfo` (`all?: ApprovalInfo[]`), `ApprovalInfo` (`_account_id`, `value?`),
  `CommentInfo` (`id`, `path?`, `line?`, `side?`, `patch_set?`, `in_reply_to?`,
  `unresolved?`, `author?`, `message?`, `updated`), `ReviewInput` (§4).
- `tests/gerrit-mock.ts`: in-memory changes/comments; serves every endpoint above with
  the `)]}'` prefix; records review POST bodies; rejects requests missing the signature
  headers with 401 (it does not verify signatures).
- Done: `tests/gerrit-endpoints.test.ts` covers each method against the mock.
- Manual check (needs Part D done): `node -e` script calling `self()` against the real
  server prints `agent`.

**C4. `lib/setup.ts` — repo setup.**
```ts
export async function ensureRepoSetup(execFn: Exec, repoRoot: string, api: GerritApi, remote: RemoteInfo): Promise<{ changed: string[] }>
```
- Desired keys: `templates.commit_trailers` =
  `if(!trailers.contains_key("Change-Id"), format_gerrit_change_id_trailer(self))`;
  `gerrit.default-remote` = `gerrit`; `revset-aliases."trunk()"` =
  `<projectHead>@gerrit`.
- For each: `jj --no-pager config get <key>` (non-zero = unset); if different, `jj
  --no-pager config set --repo <key> <value>`. Return the keys changed.
- Then `jj --no-pager git fetch --remote gerrit`, and check `trunk()` is not `root()`
  (`jj log -r 'trunk() & root()' --no-graph -T 'change_id'` prints nothing).
- Done: `tests/setup.test.ts` with a fake `Exec` (asserts exact argv); second run with
  matching values changes nothing. Manual: run in `/home/chrisseto/scratch/test-repo`;
  `jj log -r 'trunk()'` shows `main@gerrit`.

**C5. `lib/jj.ts` — jj wrappers.**
(In the table, `\|` is Markdown escaping; the real templates use `|`.)
All calls: `jj --no-pager <args>`, cwd = repo root, plus identity args
`--config user.name=<name> --config user.email=<email>` for commands that rewrite
(`describe`, `metaedit`, `squash`). Functions and exact commands:

| Function | Command | Returns |
|---|---|---|
| `resolveDefaultRevision()` | `log -r @ --no-graph -T 'description'`; empty → `@-` | `"@"` or `"@-"` |
| `commitInfo(rev)` | `log -r <rev> --no-graph -T 'change_id ++ "\t" ++ commit_id ++ "\t" ++ committer.email() ++ "\t" ++ empty ++ "\t" ++ conflict ++ "\n"'` | `{ jjChangeId, commitId, committerEmail, empty, conflict }` (error if not exactly one line) |
| `gerritChangeId(rev)` | `log -r <rev> --no-graph -T 'self.trailers().filter(\|t\| t.key() == "Change-Id").map(\|t\| t.value()).join("\n")'` | string or `undefined` |
| `ensureChangeIdTrailer(rev)` | if missing: `log -r <rev> --no-graph -T 'description'` + `log -r <rev> --no-graph -T 'format_gerrit_change_id_trailer(self)'`, then `describe -r <rev> --stdin` with `description.trimEnd() + "\n\n" + trailer` | the Change-Id |
| `makeAgentCommitter(rev, email)` | if `committerEmail !== email`: `metaedit --force-rewrite -r <rev>` | — |
| `stackSize(rev)` | `log -r 'trunk()..<rev>' --no-graph -T 'change_id ++ "\n"'` | line count |
| `parentChangeIds(rev)` | `log -r 'parents(<rev>)' --no-graph -T 'change_id ++ "\n"'` | string[] |
| `squashInto(target)` | `squash --from @ --into <target> --use-destination-message` | — |
| `upload(rev, branch, opts)` | `gerrit upload -r <rev> -b <branch> [--dry-run] [--topic T] [--reviewer R]… [--wip\|--ready]` | stdout + stderr |
| `parseChangeUrl(output)` | regex `https?://\S+/c/\S+/\+/(\d+)` | `{ url, number }` or `undefined` |

- Done: `tests/jj.test.ts` creates a throwaway repo in a temp dir (`jj git init`, a
  commit, `jj describe`), and covers every function except `upload` against real jj.
  `upload` is tested with a fake `Exec` (argv only).

**C6. `lib/state.ts`.**
```ts
export const ENTRY_TYPE = "gerrit_review"
export function latestState(entries: readonly unknown[]): GerritChangeState | undefined
export function persist(pi: ExtensionAPI, s: GerritChangeState): void   // sets updatedAt, appendEntry
```
- `GerritChangeState` exactly as §10. `latestState` takes the branch entries, keeps
  custom entries of `ENTRY_TYPE`, returns the last one (check the entry shape against
  pi's `types.d.ts` and the todo.ts example).
- Done: `tests/state.test.ts` — mixed entries → last gerrit entry; none → `undefined`.

**C7. `gerrit_status` tool** (`lib/tools/status.ts`, registered in `index.ts`).
- Repo guard: resolve the repo root with `jj --no-pager root` from `ctx.cwd`; refuse
  if it differs from `state.repoRoot`.
- Output (`content` text, plus the same data in `details`): status, current patchset,
  WIP, each label's values from `labels.*.all`, `unresolved_comment_count`, watcher
  state, and comments in the §7 shape, newest patchset first, grouped by file.
- Done: tool test against the mock (call `execute` directly with a fake `ctx`).

**C8. `gerrit_submit` tool.**
Implements the §7 row in this order: load config → API (`self()` for identity) →
`ensureRepoSetup` → revision (`resolveDefaultRevision` unless given) →
`stackSize === 1` else fail (`"<rev> has N unpushed ancestors; upload them first or
rebase"`) → `ensureChangeIdTrailer` → `makeAgentCommitter` → `upload` with
`--dry-run`, then for real → `lookup(changeId)` (fallback `parseChangeUrl`) → build and
persist state (`jjChangeId` from `commitInfo`, `revisionShaByPatchset` from
`revisions`, `watch.deadlineAt = now + timeoutMinutes`, `lastNotified = null`) → start
the watcher (C10; no-op until then) → return URL + patchset.
- Done: tool test with fake `Exec` + mock API asserting the call order and the state.
  Manual (needs Part D + provisioning): in `test-repo`, `/gerrit submit y` creates a
  change on `scratch`; Gerrit shows uploader and committer `agent`, author Chris Seto;
  running it again after an edit creates PS2.

**C9. Verify comment shape (manual, one-off).**
On the C8 change, have a human add one inline comment and one reply in the web UI.
Then run `gerrit_status` and record in PLAN.md §4: whether every comment has `id` and
`patch_set`, and whether posting a reply on a different patchset than the parent
returns 400 (try it once with `review()` from a `node -e` script). Update §4's
"unverified" note accordingly.

**C10. `lib/wait.ts` — watcher.**
```ts
export type Outcome = "approved" | "done" | "abandoned" | "timeout" | null
export function evaluate(change: ChangeInfo, ownerId: number, approveAt: number, deadlineAt: string, now: number): Outcome
export class Watcher { constructor(deps: { pi: ExtensionAPI; api: () => GerritApi; getState: () => GerritChangeState | undefined; setState: (s: GerritChangeState) => void; pollSeconds: number; isIdle: () => boolean }); start(): void; stop(): void; pollOnce(): Promise<void> }
```
- `evaluate` per §9; precedence: done, abandoned, timeout, approved.
- `start()` is idempotent (clears any existing `setInterval` first). `pollOnce`:
  fetch `detail`, `evaluate`, apply the §9 `lastNotified` rule, update state on
  done/abandoned/timeout, send the wake (`sendUserMessage(msg)` if idle, else with
  `{ deliverAs: "followUp" }`) inside try/catch. Wake text: one line, e.g. `Gerrit
  change 42 is approved (Code-Review +2 by <name>). Tell the user.`
- `session_start`: reconstruct state with `latestState`, then `start()` if `status =
  waiting && watch.enabled`. `session_shutdown`: `stop()`.
- Done: `tests/wait.test.ts` — `evaluate` table (each outcome, owner vote ignored,
  negative vote blocks, WIP blocks, unresolved blocks); `pollOnce` sends exactly one
  wake for a persisting outcome, a second after it clears and recurs, and uses
  `followUp` when busy.

**C11. `gerrit_push_update` tool.**
Order: guard → `commitInfo(state.jjChangeId)`; `conflict` → return `conflict` →
`commitInfo("@")`: if its `jjChangeId` is the tracked one → no squash; else if
`parentChangeIds("@")` is exactly `[tracked]` → if `@` empty fail `"no fix in the
working copy"`, else `squashInto(tracked)`; else fail `"@ is neither the tracked change
nor its child"` → `makeAgentCommitter(tracked)` → `upload` → poll `detail` up to 3
times, 2s apart, until `current_revision`'s `_number` > `lastPatchset` → `verified` or
`unverified` → update state (`lastPatchset`, SHA map).
- Done: tool test covering the four `@` cases, conflict, verified, and unverified
  (mock never advances).

**C12. `lib/reply.ts` + `gerrit_reply` tool.**
```ts
export function groupReplies(replies: { commentId: string; message: string; unresolved?: boolean }[], comments: Record<string, CommentInfo[]>): Map<number, ReviewInput["comments"]>
```
- Look up each `commentId` in the flattened comments; unknown id → throw listing the
  bad ids (nothing is posted). Each reply becomes `{ line, side, message, in_reply_to:
  id, unresolved: reply.unresolved ?? false }` under its parent's `path`, grouped by
  the parent's `patch_set`. Comments without `line` (file-level) omit `line`.
- Tool: `comments()` once → `groupReplies` → fresh `detail` for patchset → SHA → one
  `review()` per patchset, ascending; the newest gets `message: summary` and `notify:
  "OWNER_REVIEWERS"`.
- Done: `tests/reply.test.ts` — grouping across two patchsets, unknown id, file-level
  comment, `unresolved` always present; tool test checks one POST per patchset to the
  right SHA, and the summary only on the newest.

**C13. Commands, guidance, status line.**
- `/gerrit setup|status|submit [rev]|config|wip on|off|watch on|off|status` per §8;
  each calls the same functions as the tools.
- `before_agent_start`: when a non-done state exists, add the §7 loop protocol as a
  section via `event.systemPromptOptions` (see pi docs); otherwise add nothing.
- TUI status line (only when `ctx.hasUI`): `gerrit: #<n> PS<k> <status>`.
- Done: each command runs in pi against the mock or real server; the guidance appears
  only while a change is tracked.

---

### Part D — acceptance

**D1. Operator checklist** (the operator runs these after deploying Part A; the
implementer writes them into the README, not runs them):
1. `curl -u agent:wrong http://gerrit.home.seto.xyz/a/accounts/self` → 401.
2. `scripts/sign-curl.sh agent ~/scratch/gerrit_dev GET …/a/accounts/self` → JSON
   with `"username":"agent"`.
3. Same with a key not registered on `agent` → 401.
4. Re-send the exact headers from 2 → 401 (replay).
5. `curl -H 'X-Remote-User: agent' …/a/accounts/self` (unsigned) → 401.
6. Signed POST with a body changed after signing → 401.
7. Human login in the web UI still works.

**D2. End-to-end run** (implementer + human reviewer): in `test-repo`, ask pi to submit
a change; the reviewer comments; the agent fixes, pushes PS2, and replies; the reviewer
resolves nothing and +2s; the agent is woken as `approved`. Each thread shows a
threaded reply on its own patchset, marked resolved.
