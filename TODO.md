# TODO — deferred choices

All deferred/undecided design choices land here. First entry is the next one to pick up.

1. **Non-trunk() branch selection** — today the branch is always the jj trunk branch
   (`trunk()` revset, resolved via jj; nothing is configured for it in `jj-gerrit.toml`).
   When we want a feature branch as target (or several), the extension must derive the
   branch from jj — e.g. the target branch of the revision being uploaded, or an explicit
   `-b` flag — and pass `--remote-branch` to `jj gerrit upload` accordingly. Note:
   `trunk()` resolves to a *commit*, not a bookmark name; the branch name needs to be
   derived from the trunk's remote bookmark (e.g. `main@gerrit` → `main`), and is empty
   in repos without a configured default remote. Resolve and pass explicitly rather
   than relying on `gerrit.default-remote-branch`.
