import { jj, jjConfigGet } from "./exec.ts";

/** Same shape as pi-tui's AutocompleteItem (kept local so pi-tui needn't be a dependency). */
export interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

export interface CompletionData {
	/** Gerrit remote name, for descriptions. */
	remote?: string;
	/** Bookmarks on the Gerrit remote: the branches you can upload to. */
	branches: { name: string; tracked: boolean }[];
	/** Local bookmarks, offered as revsets. */
	bookmarks: string[];
	/** The running watcher's revset, if any. */
	watchedRevset?: string;
}

const FLAGS = [
	{ flag: "--dry-run", alias: "-n", description: "preview the upload; nothing is pushed or watched" },
	{ flag: "--branch", alias: "-b", description: "target branch instead of inferring it" },
];

const REVSETS = [
	{ revset: "trunk()..@", description: "default: everything between trunk and @" },
	{ revset: "@", description: "the working-copy change (and its mutable ancestors)" },
	{ revset: "@-", description: "the parent of @ (and its mutable ancestors)" },
];

/**
 * Completions for `/gerrit-review <text>`. pi replaces the whole argument text with an item's
 * `value`, so every value is the full text up to the cursor with the last word completed.
 *
 * - after `-b` / `--branch` / `--branch=`: branches on the Gerrit remote, tracked ones first
 * - a word starting with `-`: flags not given yet
 * - otherwise: the watched revset, common revsets and local bookmarks, plus flags on an empty word
 */
export function completeReviewArgs(text: string, data: CompletionData): CompletionItem[] | null {
	const [, head, word] = text.match(/^([\s\S]*?)(\S*)$/)!;
	const items: CompletionItem[] = [];
	const seen = new Set<string>();
	const add = (value: string, label: string, description?: string) => {
		if (seen.has(value)) return;
		seen.add(value);
		items.push({ value, label, ...(description ? { description } : {}) });
	};

	// Branch name: `-b <word>`, `--branch <word>` or `--branch=<word>`.
	const eq = word.match(/^(--branch=|-b=)(.*)$/);
	const afterFlag = /(^|\s)(-b|--branch)\s+$/.test(head);
	if (eq || afterFlag) {
		const before = eq ? head + eq[1] : head;
		const partial = eq ? eq[2] : word;
		const where = data.remote ? ` on ${data.remote}` : "";
		const branches = [...data.branches].sort((a, b) => Number(b.tracked) - Number(a.tracked) || a.name.localeCompare(b.name));
		for (const b of branches) {
			if (b.name.startsWith(partial)) add(`${before}${b.name} `, b.name, b.tracked ? `tracked${where}` : `untracked${where}`);
		}
		return items.length ? items : null;
	}

	const used = (f: (typeof FLAGS)[number]) => new RegExp(`(^|\\s)(${f.flag}|${f.alias})(?=[\\s=]|$)`).test(head);
	const addFlags = () => {
		for (const f of FLAGS) {
			if (used(f)) continue;
			if (f.flag.startsWith(word) || f.alias.startsWith(word)) add(`${head}${f.flag} `, f.flag, `${f.alias}: ${f.description}`);
		}
	};

	if (word.startsWith("-")) {
		addFlags();
		return items.length ? items : null;
	}

	if (data.watchedRevset?.startsWith(word)) add(`${head}${data.watchedRevset} `, data.watchedRevset, "the watched revset");
	for (const r of REVSETS) if (r.revset.startsWith(word)) add(`${head}${r.revset} `, r.revset, r.description);
	for (const b of [...data.bookmarks].sort()) if (b.startsWith(word)) add(`${head}${b} `, b, "bookmark");
	if (!word) addFlags();
	return items.length ? items : null;
}

const CACHE_MS = 10_000;
let cache: { cwd: string; at: number; data: Promise<Omit<CompletionData, "watchedRevset">> } | undefined;

/**
 * Remote branches and local bookmarks from jj, cached briefly so completing doesn't spawn jj on
 * every keystroke. Failures (not a jj repo, no remote configured) just mean fewer suggestions.
 */
export function loadCompletionData(cwd: string, remote?: string): Promise<Omit<CompletionData, "watchedRevset">> {
	const now = Date.now();
	if (cache && cache.cwd === cwd && now - cache.at < CACHE_MS) return cache.data;
	const data = (async () => {
		const name = remote ?? (await jjConfigGet(cwd, "gerrit.default-remote"));
		const lines = (s: string) => s.split("\n").filter(Boolean);
		const [branches, bookmarks] = await Promise.all([
			name
				? jj(cwd, ["bookmark", "list", "--remote", `exact:${JSON.stringify(name)}`, "-T", 'if(remote, name ++ "\\t" ++ tracked ++ "\\n")'])
						.then((out) =>
							lines(out).map((l) => {
								const [n, tracked] = l.split("\t");
								return { name: n, tracked: tracked === "true" };
							}),
						)
						.catch(() => [])
				: Promise.resolve([]),
			jj(cwd, ["bookmark", "list", "-T", 'if(!remote, name ++ "\\n")'])
				.then(lines)
				.catch(() => []),
		]);
		return { remote: name, branches, bookmarks };
	})();
	cache = { cwd, at: now, data };
	return data;
}
