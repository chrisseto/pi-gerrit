import { jj, run } from "./exec.ts";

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

/** The commits `jj gerrit upload -r <revset>` uploads: the revset plus its mutable ancestors. */
export async function uploadedCommits(cwd: string, revset: string, reviewUrl: string): Promise<UploadedCommit[]> {
	const out = await jj(cwd, ["log", "--no-graph", "-r", `mutable() & ::(${revset})`, "-T", TRAILER_TEMPLATE]);
	return out
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [jjChangeId, changeIds = "", links = "", generated = "", subject = ""] = line.split("\t");
			return { jjChangeId, changeId: gerritChangeId(changeIds, links, generated, reviewUrl), subject };
		});
}

/**
 * `jj gerrit upload -r <revset>`. No --remote / -b: jj reads gerrit.default-remote and
 * gerrit.default-remote-branch itself, so this is exactly the command a person would run
 * (resolveConfig has already checked both are set).
 */
export async function upload(cwd: string, revset: string, opts: { dryRun?: boolean } = {}): Promise<string> {
	const args = ["--no-pager", "--color=never", "gerrit", "upload", "-r", revset];
	if (opts.dryRun) args.push("--dry-run");
	// The user's own environment and git config, untouched, except that git and ssh must never
	// wait on a prompt that nobody can answer inside pi.
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
	const r = await run("jj", args, { cwd, env });
	const output = `${r.stdout}${r.stderr}`.trim();
	if (r.code !== 0) throw new Error(`jj gerrit upload -r '${revset}'${opts.dryRun ? " --dry-run" : ""} failed:\n${output}`);
	return output;
}
