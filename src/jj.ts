import { jj, jjConfigGet, run } from "./exec.ts";

// Per commit: jj change id, Change-Id trailer values, Link trailer values, the id jj would
// generate, and the subject. Tab-separated; multiple trailer values are joined with spaces.
// (format_gerrit_change_id_trailer returns a Template ending in a newline, hence stringify().trim().)
const TRAILER_TEMPLATE =
	'change_id ++ "\\t" ++ ' +
	'trailers.filter(|t| t.key() == "Change-Id").map(|t| t.value()).join(" ") ++ "\\t" ++ ' +
	'trailers.filter(|t| t.key() == "Link").map(|t| t.value()).join(" ") ++ "\\t" ++ ' +
	'stringify(format_gerrit_change_id_trailer(self)).trim() ++ "\\t" ++ ' +
	'description.first_line() ++ "\\n"';

const CHANGE_ID_RE = /^I[0-9a-f]{40}$/;

/**
 * The Change-Id Gerrit will see for one commit, following `jj gerrit upload`'s rules:
 * an existing `Change-Id` trailer wins; otherwise a `Link: <review-url>/id/I...` trailer
 * (Gerrit accepts these when the URL matches its canonical web URL); otherwise, if the commit has
 * neither, jj adds a `Link` trailer made from the jj change id. A commit with only some *other*
 * Link trailer gets nothing from jj, so Gerrit can't track it; that returns undefined.
 */
export function gerritChangeId(changeIds: string, links: string, generated: string, reviewUrl: string): string | undefined {
	const explicit = changeIds.split(" ").find((v) => CHANGE_ID_RE.test(v));
	if (explicit) return explicit;
	const prefix = `${reviewUrl.replace(/\/+$/, "")}/id/`;
	for (const link of links.split(" ")) {
		if (link.startsWith(prefix) && CHANGE_ID_RE.test(link.slice(prefix.length))) return link.slice(prefix.length);
	}
	if (changeIds || links) return undefined;
	const id = generated.replace(/^Change-Id:\s*/, "").trim();
	return CHANGE_ID_RE.test(id) ? id : undefined;
}

export interface UploadedCommit {
	jjChangeId: string;
	changeId?: string;
	subject: string;
}

/** A jj string literal (jj accepts JSON-style double-quoted strings). */
const jjString = (s: string) => JSON.stringify(s);

const IMMUTABLE_HEADS_KEY = 'revset-aliases."immutable_heads()"';

/**
 * `--config` args that make every commit already on the Gerrit remote immutable, on top of the
 * user's own `immutable_heads()`.
 *
 * `jj gerrit upload -r X` uploads `mutable()::X`, whatever X is, and adds a Link trailer to every
 * uploaded commit that lacks one. jj's default immutable set covers trunk() and *untracked* remote
 * bookmarks, but not tracked ones. So with a tracked `release@gerrit`, commits that have already
 * landed on release would be rewritten and pushed again as new changes. Marking the remote's
 * bookmarks immutable is the only way to keep them out.
 */
export async function landedImmutableConfig(cwd: string, remote: string): Promise<string[]> {
	// jj's own default is `builtin_immutable_heads()`, so this is set unless jj is very broken.
	const current = (await jjConfigGet(cwd, IMMUTABLE_HEADS_KEY)) ?? "builtin_immutable_heads()";
	const value = `(${current}) | remote_bookmarks(remote=exact:${jjString(remote)})`;
	// The --config value is a TOML expression; a JSON string is a valid TOML basic string.
	return ["--config", `${IMMUTABLE_HEADS_KEY}=${JSON.stringify(value)}`];
}

/**
 * The commits `jj gerrit upload -r <revset>` uploads: the revset plus its mutable ancestors, with
 * the same immutability override `upload` uses.
 */
/**
 * The revset actually passed to `jj gerrit upload -r`, given what the user asked for.
 *
 * jj refuses commits *named* in -r that it can't upload, even though it quietly skips the same
 * commits when it adds ancestors itself:
 * - immutable ones ("Commit … is immutable"). With landedImmutableConfig, commits already on a
 *   Gerrit branch are immutable, and `trunk()..@` still names them when the stack sits on a
 *   non-trunk branch (`feat/x@gerrit` lies between trunk and @). They're already uploaded.
 * - an empty, undescribed working-copy commit ("Refusing to upload revision … because it is
 *   empty"), which `trunk()..@` names whenever you've just run `jj new`. Without it, jj uploads
 *   its parent, as plain `jj gerrit upload` does.
 * `immutable()` must be evaluated with the same landedImmutableConfig override.
 */
export function uploadRevset(revset: string): string {
	return `(${revset}) ~ immutable() ~ (empty() & description(exact:""))`;
}

export async function uploadedCommits(cwd: string, revset: string, reviewUrl: string, remote: string): Promise<UploadedCommit[]> {
	const out = await jj(cwd, [
		...(await landedImmutableConfig(cwd, remote)),
		"log",
		"--no-graph",
		"-r",
		`mutable() & ::(${uploadRevset(revset)})`,
		"-T",
		TRAILER_TEMPLATE,
	]);
	return out
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [jjChangeId, changeIds = "", links = "", generated = "", subject = ""] = line.split("\t");
			return { jjChangeId, changeId: gerritChangeId(changeIds, links, generated, reviewUrl), subject };
		});
}

/** A target branch and how it was chosen, e.g. "closest tracked bookmark release@gerrit". */
export interface BranchChoice {
	branch: string;
	source: string;
}

/**
 * Pick the target branch from the bookmarks found on the closest ancestor(s) tracked on the
 * Gerrit remote. `heads` has one entry per head commit, each listing that commit's bookmark names.
 * One name wins outright. Several (two bookmarks on one commit, or a merge of two branches) are
 * settled by `fallback` (gerrit.default-remote-branch) if it's among them. None falls back to
 * `fallback`. Otherwise it's an error: there's no right answer to guess.
 */
export function pickBranch(heads: string[][], remote: string, revset: string, fallback?: string): BranchChoice {
	const names = [...new Set(heads.flat())].sort();
	if (names.length === 1) return { branch: names[0], source: `closest tracked bookmark ${names[0]}@${remote}` };
	if (fallback && names.length === 0) {
		return { branch: fallback, source: `gerrit.default-remote-branch; no ancestor has a bookmark tracked on ${remote}` };
	}
	if (fallback && names.includes(fallback)) {
		return { branch: fallback, source: `gerrit.default-remote-branch, breaking a tie between ${names.join(", ")}` };
	}
	if (names.length === 0) {
		throw new Error(
			`Can't infer the target branch: no ancestor of '${revset}' has a bookmark tracked on remote "${remote}". ` +
				`Pass --branch, track one (\`jj bookmark track <branch>@${remote}\`) or set a default: \`jj config set --repo gerrit.default-remote-branch <branch>\`.`,
		);
	}
	throw new Error(
		`Can't infer the target branch: the closest ancestors of '${revset}' tracked on remote "${remote}" have several bookmarks ` +
			`(${names.join(", ")}). Pass --branch, or set gerrit.default-remote-branch to one of them to break the tie.`,
	);
}

/**
 * The Gerrit branch `revset` should land on: the closest ancestor commit(s) that carry a bookmark
 * tracked on the Gerrit remote (e.g. `main@gerrit`), and that bookmark's name.
 */
export async function inferBranch(cwd: string, revset: string, remote: string, fallback?: string): Promise<BranchChoice> {
	const r = jjString(remote);
	const out = await jj(cwd, [
		"log",
		"--no-graph",
		"-r",
		`heads(::(${revset}) & tracked_remote_bookmarks(remote=exact:${r}))`,
		"-T",
		`remote_bookmarks.filter(|b| b.remote() == ${r} && b.tracked()).map(|b| b.name()).join(" ") ++ "\\n"`,
	]);
	const heads = out
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ").filter(Boolean));
	return pickBranch(heads, remote, revset, fallback);
}

/**
 * `name@remote` as a jj revset symbol, e.g. `feat/nogo@gerrit`. Bookmark names like `feat/x`,
 * `v1.2` or `a+b` parse as-is; anything else (or anything containing `..`/`::`, which would parse
 * as a range) is quoted.
 */
export function remoteBookmarkSymbol(name: string, remote: string): string {
	const q = (s: string) => (/^[\w./+-]+$/.test(s) && !s.includes("..") ? s : jjString(s));
	return `${q(name)}@${q(remote)}`;
}

/**
 * The revset uploaded when none is given: everything between the target branch on Gerrit and @,
 * e.g. `feat/nogo@gerrit..@`. If that bookmark doesn't exist yet (`--branch` naming a new
 * branch), falls back to `trunk()..@`.
 */
export async function defaultRevset(cwd: string, branch: string, remote: string): Promise<string> {
	const symbol = remoteBookmarkSymbol(branch, remote);
	const found = await jj(cwd, ["log", "--no-graph", "-r", `present(${symbol})`, "-T", '"x"']);
	return found ? `${symbol}..@` : "trunk()..@";
}

/**
 * `jj gerrit upload -r <revset> -b <branch>`. No --remote: jj reads gerrit.default-remote itself
 * (resolveConfig has already checked it's set). The branch is passed explicitly because it's
 * inferred per revset (see inferBranch). `remote` is only used to keep commits already on it
 * immutable (see landedImmutableConfig).
 */
export async function upload(
	cwd: string,
	revset: string,
	branch: string,
	remote: string,
	opts: { dryRun?: boolean } = {},
): Promise<string> {
	const immutable = await landedImmutableConfig(cwd, remote);
	// The user's own environment and git config, untouched, except that git and ssh must never
	// wait on a prompt that nobody can answer inside pi.
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
	const push = async (rev: string) => {
		const args = ["--no-pager", "--color=never", ...immutable, "gerrit", "upload", "-r", rev, "-b", branch];
		if (opts.dryRun) args.push("--dry-run");
		const r = await run("jj", args, { cwd, env });
		return { code: r.code, output: `${r.stdout}${r.stderr}`.trim() };
	};
	const fail = (rev: string, output: string) =>
		new Error(`jj gerrit upload -r '${rev}' -b ${branch}${opts.dryRun ? " --dry-run" : ""} failed:\n${output}`);

	const toPush = uploadRevset(revset);
	const first = await push(toPush);
	if (first.code === 0) return first.output;
	if (!isOnlyNoNewChanges(first.output)) throw fail(revset, first.output);

	// Gerrit already has the head jj pushed. jj pushes heads one at a time and stops at the first
	// rejection, so with several heads the rest may not have been pushed: push each one on its own.
	const heads = (await jj(cwd, [...immutable, "log", "--no-graph", "-r", `heads(${toPush})`, "-T", 'commit_id ++ "\\n"']))
		.split("\n")
		.filter(Boolean);
	if (heads.length <= 1) return `${first.output}\n\n${UP_TO_DATE_NOTE}`;
	const outputs: string[] = [];
	for (const head of heads) {
		const r = await push(head);
		if (r.code !== 0 && !isOnlyNoNewChanges(r.output)) throw fail(head, r.output);
		outputs.push(r.output);
	}
	return `${outputs.join("\n")}\n\n${UP_TO_DATE_NOTE}`;
}

const UP_TO_DATE_NOTE = "Gerrit already had some of these commits (no new changes); that's fine, they're up to date.";

/** The refs a `jj gerrit upload` push was rejected for, from jj's "The remote rejected the following updates:" list. */
export function rejectedRefs(output: string): { ref: string; reason?: string }[] {
	const at = output.indexOf("The remote rejected the following updates:");
	if (at < 0) return [];
	const refs: { ref: string; reason?: string }[] = [];
	for (const line of output.slice(at).split("\n").slice(1)) {
		const m = line.match(/^\s+(\S+)(?: \(reason: (.*)\))?$/);
		if (!m) break;
		refs.push({ ref: m[1], ...(m[2] !== undefined ? { reason: m[2] } : {}) });
	}
	return refs;
}

/**
 * Gerrit answers a push of commits it already has with "no new changes", and jj then exits 1.
 * Re-uploading an unchanged stack is normal (`/gerrit-review` twice, or the agent re-uploading
 * after a reply-only review), so that one rejection counts as success.
 */
export function isOnlyNoNewChanges(output: string): boolean {
	const refs = rejectedRefs(output);
	return refs.length > 0 && refs.every((r) => r.reason === "no new changes");
}
