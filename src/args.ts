export interface ReviewArgs {
	dryRun: boolean;
	/** `-b <name>` / `--branch <name>` / `--branch=<name>`: target branch, skipping inference. */
	branch?: string;
	revset: string;
}

/**
 * Split `/gerrit-review` arguments into flags and a revset. `--dry-run` / `-n` and `-b` /
 * `--branch` may appear anywhere as whole words; the rest of the text, untouched apart from
 * trimming, is the revset (revsets can contain spaces, including inside string literals).
 */
export function parseReviewArgs(raw: string): ReviewArgs {
	const dryFlag = /(^|\s)(--dry-run|-n)(?=\s|$)/g;
	const dryRun = dryFlag.test(raw);
	let rest = raw.replace(dryFlag, "$1");

	const branchFlag = /(^|\s)(?:-b|--branch)(?:=|\s+)([^\s-]\S*)(?=\s|$)/g;
	const branches = [...rest.matchAll(branchFlag)].map((m) => m[2]);
	if (branches.length > 1) throw new Error(`--branch given more than once (${branches.join(", ")}).`);
	rest = rest.replace(branchFlag, "$1");
	if (/(^|\s)(-b|--branch)(=|\s|$)/.test(rest)) throw new Error("--branch needs a branch name, e.g. `-b main`.");

	return { dryRun, ...(branches.length ? { branch: branches[0] } : {}), revset: rest.trim() };
}
