/**
 * Split `/gerrit-review` arguments into flags and a revset. `--dry-run` / `-n` may appear anywhere
 * as a whole word; the rest of the text, untouched apart from trimming, is the revset (revsets can
 * contain spaces, including inside string literals).
 */
export function parseReviewArgs(raw: string): { dryRun: boolean; revset: string } {
	const flag = /(^|\s)(--dry-run|-n)(?=\s|$)/g;
	const dryRun = flag.test(raw);
	return { dryRun, revset: raw.replace(flag, "$1").trim() };
}
