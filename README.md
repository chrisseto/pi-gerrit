# pi-gerrit

A pi package for doing code review with jj and Gerrit.

- `/gerrit-review [-b <branch>] [revset]` runs `jj gerrit upload -r <revset> -b <branch>` (default revset `<branch>@<remote>..@`, e.g. `feat/nogo@gerrit..@`: everything between the target branch on Gerrit and `@`; `trunk()..@` if that branch doesn't exist on Gerrit yet), then watches the uploaded changes. The branch is `-b`/`--branch` if given, else inferred from jj (see [Target branch](#target-branch)).
- `/gerrit-review -b <branch>` while a watcher is running re-uploads the watched revset to that branch.
- `/gerrit-review` with no arguments while a watcher is running stops it.
- Arguments tab-complete: flags, branches on the Gerrit remote after `-b`/`--branch` (tracked first), and revsets (the watched one, `trunk()..@`, `@`, `@-`, local bookmarks). Inside `/gerrit-review` arguments, `@` means a jj revision, so it doesn't open pi's file picker there; it still does everywhere else.
- `/gerrit-review --dry-run [-b <branch>] [revset]` (or `-n`) runs `jj gerrit upload --dry-run` and lists the target branch (and how it was chosen) and each commit it would push with its Change-Id and whether it updates an existing Gerrit change or creates a new one. Nothing is pushed, and the watcher isn't started, stopped or changed. With no revset it previews the watched revset (and its `--branch`) if one is running, else the default revset. Gerrit credentials are optional for a dry run; without them the existing-change lookup is skipped.
- Every 30s the extension polls Gerrit's REST API. When someone else comments or votes, it injects a prompt into the session once the agent is idle. The agent fixes the code with `jj new <change>` + `jj squash --into <change>`, re-uploads with the `gerrit_upload` tool, and resolves or replies to threads with `gerrit_reply`.
- The watcher stops when every change is merged or abandoned. Its state is kept in `~/.pi/agent/pi-gerrit/watchers/<session>.json`, so it resumes when you resume the session.
- The status line shows `gerrit: watching N/M open` whenever a watcher is running, including right after a resumed session picks it back up (`gerrit: resuming watcher…` while it reconnects). Poll errors are appended (`… · error: …`) without hiding that the watcher is still running. If a saved watcher can't be resumed, the status line says so.
- Uploading is idempotent. Gerrit rejects a push of commits it already has with `no new changes`, and `jj gerrit upload` then exits non-zero. The extension treats that as success and goes on to watch the changes. Any other rejection is still an error.

## Install

```sh
pi install /path/to/pi-gerrit          # local checkout (loaded in place, edits apply on /reload)
pi install git:<host>/<repo>           # or from git
pi -e /path/to/pi-gerrit               # try it for one session without installing
```

The package has no runtime dependencies. It only imports pi's host-provided packages (`@earendil-works/pi-coding-agent`, `typebox`), which are declared as peers.

## Develop

```sh
pnpm install
pnpm check        # tsc --noEmit + vitest
```

Layout:

| file | |
|---|---|
| `src/index.ts` | extension entry: command, tools, watcher, lifecycle |
| `src/config.ts` | jj + pi settings, env capture |
| `src/jj.ts` | `jj gerrit upload`, trailer → Change-Id mapping |
| `src/gerrit.ts` | REST client and types |
| `src/threads.ts` | comment threading |
| `src/prompt.ts` | review prompt injected into the session |
| `src/state.ts` | watcher state on disk |
| `src/args.ts` | `/gerrit-review` argument parsing |
| `src/complete.ts` | `/gerrit-review` argument completion |

## Config

### jj (required)

Where and how to push is jj's config, so `jj gerrit upload` run by hand pushes to the same place. `/gerrit-review` and `gerrit_upload` refuse to run until both keys are set:

```sh
jj config set --repo gerrit.default-remote gerrit
jj config set --repo gerrit.review-url http://gerrit.example.com/
```

- `gerrit.review-url` makes `jj gerrit upload` add `Link: <review-url>/id/I<id>` trailers instead of `Change-Id`. The extension also uses it as the REST base URL.
- It must match Gerrit's canonical web URL (`gerrit.canonicalWebUrl` on the server). Gerrit only reads a `Link` trailer that starts with `<canonicalWebUrl>id/`. If they differ, Gerrit makes a new change on every upload, and the extension lists those commits as "not watched".
- The Gerrit project comes from the remote's URL.

### Target branch

The branch each upload targets is inferred from the revset being uploaded: the closest ancestor commit with a bookmark *tracked* on the Gerrit remote (`main@gerrit`, `release-1.2@gerrit`, ...), i.e. the bookmarks in

```
heads(::(<revset>) & tracked_remote_bookmarks(remote=exact:"<gerrit.default-remote>"))
```

The name is passed to `jj gerrit upload` as `-b`. Local-only bookmarks and untracked remote bookmarks are ignored, so to target a branch, track it: `jj bookmark track release-1.2 --remote gerrit`.

`gerrit.default-remote-branch` is optional. If set, it's used when no such ancestor exists, and to break a tie when the closest ancestors carry several tracked bookmarks (two bookmarks on one commit, or a merge of two branches). Without it, those cases are an error.

`jj gerrit upload -r X` always uploads `X` plus all its mutable ancestors, and jj's default `immutable_heads()` doesn't cover *tracked* remote bookmarks. Left alone, uploading on top of a tracked `release@gerrit` would rewrite the commits already on `release` (adding `Link` trailers) and push them as new changes. So every upload adds the Gerrit remote's bookmarks to your `immutable_heads()` for that one command:

```
--config 'revset-aliases."immutable_heads()"="(<your immutable_heads()>) | remote_bookmarks(remote=exact:\"gerrit\")"'
```

Your own `immutable_heads()` definition is kept; the remote's bookmarks are added to it. To get the same behaviour when running `jj gerrit upload` by hand, put that in your jj config.

To skip inference, pass `-b <branch>` / `--branch <branch>` (or `--branch=<branch>`) to `/gerrit-review`. The watcher keeps it, so the agent's re-uploads go to the same branch; a later `/gerrit-review <revset>` without `-b` goes back to inferring. The `gerrit_upload` tool also takes an optional `branch` for a single upload.

### pi

Precedence: environment variable, then `.pi/settings.json` in the project, then `~/.pi/agent/settings.json` (both under the `"gerrit"` key).

| env | settings | default |
|---|---|---|
| `GERRIT_USER` | `gerrit.user` | required |
| `GERRIT_HTTP_PASSWORD` | `gerrit.httpPassword` | required (Gerrit, Settings, HTTP Credentials) |
| `GERRIT_POLL_INTERVAL` | `gerrit.pollInterval` | `30` (seconds) |

### Isolation

The extension's config never reaches the rest of the system:

- **Push:** `gerrit_upload` runs `jj gerrit upload` with *your* git/jj config. It doesn't add credentials, set git config or change remotes. Your git must already be able to push (credential helper, `.netrc`, gitcookies, or SSH). The only additions are `GIT_TERMINAL_PROMPT=0` and SSH `BatchMode=yes`, so a missing credential fails with an error instead of hanging pi on a prompt, and a one-off `--config` that marks commits already on the Gerrit remote immutable (see [Target branch](#target-branch)).
- **Env vars:** `GERRIT_*` variables are removed from `process.env` when the extension loads. Child processes (the agent's bash tool, jj, git, other extensions' subprocesses) never see them.
- **HTTP password:** used only for REST calls made inside pi's process. It's never passed to a subprocess or written to disk by the extension.

The settings files themselves are still readable by anything that can read your home directory, the agent included. If that matters, use the env vars rather than `settings.json`.
