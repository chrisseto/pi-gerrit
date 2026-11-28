# pi-gerrit

Single-file pi extension (`pi-gerrit.ts`) for doing code review with jj and Gerrit.

- `/gerrit-review [revset]` runs `jj gerrit upload -r <revset>` (default `trunk()..@`), then watches the uploaded changes.
- `/gerrit-review` with no arguments while a watcher is running stops it.
- Every 30s the extension polls Gerrit's REST API. When someone else comments or votes, it injects a prompt into the session once the agent is idle. The agent fixes the code with `jj new <change>` + `jj squash --into <change>`, re-uploads with the `gerrit_upload` tool, and resolves or replies to threads with `gerrit_reply`.
- The watcher stops when every change is merged or abandoned. Its state is kept in `~/.pi/agent/pi-gerrit/watchers/<session>.json`, so it resumes when you resume the session.
- The status line shows `gerrit: watching N/M open`.

## Install

```sh
ln -s $PWD/pi-gerrit.ts ~/.pi/agent/extensions/pi-gerrit.ts   # or: pi --extension ./pi-gerrit.ts
```

## Config

Precedence: environment variable, then `.pi/settings.json` in the project, then `~/.pi/agent/settings.json` (both under the `"gerrit"` key).

| env | settings | default |
|---|---|---|
| `GERRIT_URL` | `gerrit.url` | taken from the jj remote URL |
| `GERRIT_PROJECT` | `gerrit.project` | taken from the jj remote URL |
| `GERRIT_USER` | `gerrit.user` | required |
| `GERRIT_HTTP_PASSWORD` | `gerrit.httpPassword` | required (Gerrit, Settings, HTTP Credentials) |
| `GERRIT_REMOTE` | `gerrit.remote` | jj `gerrit.default-remote`, then `gerrit`, then `origin` |
| `GERRIT_BRANCH` | `gerrit.branch` | jj `gerrit.default-remote-branch` |
| `GERRIT_POLL_INTERVAL` | `gerrit.pollInterval` | `30` (seconds) |

### Isolation

The extension's config never reaches the rest of the system:

- **Push:** `gerrit_upload` runs plain `jj gerrit upload` with *your* git/jj config. It doesn't add credentials, set git config or change remotes. Your git must already be able to push (credential helper, `.netrc`, gitcookies, or SSH). The only additions are `GIT_TERMINAL_PROMPT=0` and SSH `BatchMode=yes`, so a missing credential fails with an error instead of hanging pi on a prompt.
- **Env vars:** `GERRIT_*` variables are removed from `process.env` when the extension loads. Child processes (the agent's bash tool, jj, git, other extensions' subprocesses) never see them.
- **HTTP password:** used only for REST calls made inside pi's process. It's never passed to a subprocess or written to disk by the extension.

The settings files themselves are still readable by anything that can read your home directory, the agent included. If that matters, use the env vars rather than `settings.json`.
