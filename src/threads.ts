import type { CommentInfo } from "./gerrit.ts";

export interface Thread {
	root: CommentInfo;
	/** Chronological. */
	comments: CommentInfo[];
	last: CommentInfo;
	/** A thread's state is its last comment's. */
	unresolved: boolean;
}

/** Group comments into threads by following `in_reply_to` back to the root. */
export function buildThreads(comments: CommentInfo[]): Thread[] {
	const byId = new Map(comments.map((c) => [c.id, c]));
	const rootOf = (c: CommentInfo): CommentInfo => {
		let cur = c;
		const seen = new Set<string>();
		while (cur.in_reply_to && byId.has(cur.in_reply_to) && !seen.has(cur.id)) {
			seen.add(cur.id);
			cur = byId.get(cur.in_reply_to)!;
		}
		return cur;
	};
	const groups = new Map<string, CommentInfo[]>();
	for (const c of comments) {
		const root = rootOf(c);
		if (!groups.has(root.id)) groups.set(root.id, []);
		groups.get(root.id)!.push(c);
	}
	return [...groups.entries()].map(([rootId, list]) => {
		list.sort((a, b) => a.updated.localeCompare(b.updated));
		const last = list[list.length - 1];
		return { root: byId.get(rootId)!, comments: list, last, unresolved: !!last.unresolved };
	});
}
