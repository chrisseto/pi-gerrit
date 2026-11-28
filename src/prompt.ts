import { type ChangeInfo, type ChangeMessageInfo, who } from "./gerrit.ts";
import type { WatchedChange } from "./state.ts";
import type { Thread } from "./threads.ts";

export interface Activity {
	change: WatchedChange;
	info: ChangeInfo;
	newMessages: ChangeMessageInfo[];
	pendingThreads: Thread[];
}

function formatThread(t: Thread): string {
	const loc =
		t.root.path === "/PATCHSET_LEVEL"
			? "patchset-level"
			: `${t.root.path}${t.root.line ? `:${t.root.line}` : ""}${t.root.side === "PARENT" ? " (base side)" : ""}`;
	const lines = [`- thread on ${loc} (patch set ${t.root.patch_set ?? "?"}), reply to comment_id \`${t.last.id}\``];
	for (const c of t.comments) {
		lines.push(`    ${who(c.author)}: ${(c.message ?? "").trim().replace(/\n/g, "\n      ")}`);
	}
	return lines.join("\n");
}

/** The message injected into the session when reviewers have said something new. */
export function buildPrompt(revset: string, activity: Activity[], changeUrl: (num: number) => string): string {
	const parts: string[] = ["New Gerrit review activity on changes you uploaded. Handle **all** of it:", ""];
	for (const a of activity) {
		const cur = a.info.current_revision ? a.info.revisions?.[a.info.current_revision]?._number : undefined;
		parts.push(`## Change ${a.change.number}: ${a.info.subject}`);
		parts.push(
			`${changeUrl(a.change.number)}  |  jj change \`${a.change.jjChangeId}\`  |  Change-Id ${a.change.changeId}  |  current patch set ${cur ?? "?"}`,
		);
		if (a.newMessages.length) {
			parts.push("", "New messages (including votes):");
			for (const m of a.newMessages) {
				parts.push(`- ${who(m.author)} (patch set ${m._revision_number ?? "?"}): ${m.message.trim().replace(/\n/g, "\n  ")}`);
			}
		}
		if (a.pendingThreads.length) {
			parts.push("", "Unresolved comment threads waiting on you:");
			for (const t of a.pendingThreads) parts.push(formatThread(t));
		}
		parts.push("");
	}
	parts.push(instructions(revset));
	return parts.join("\n");
}

const instructions = (revset: string) => `\
## How to address this
1. Note the current working copy (\`jj log -r @\`) so you can return to it afterwards.
2. For each change that needs code changes: \`jj new <jj change id>\`, make the edits, then \`jj squash --into <jj change id>\`. \
Do not rewrite the change directly (keep the new+squash steps auditable). Fix any conflicts in descendants before you continue.
   Line numbers refer to the patch set the comment was made on; check the current code before you edit.
   For failing votes (e.g. Verified-1 from CI), look into the failure and fix it the same way.
3. Re-upload with the \`gerrit_upload\` tool (the default revset is \`${revset}\`). It also adds any new changes to the watch list.
4. Then call \`gerrit_reply\` once per change:
   - A thread you fully fixed with a code change: \`resolved: true\` and no message (it posts "Done").
   - A comment that is unclear, that you disagree with, that is a question, or that needs more than a code change: write a real reply. \
Leave it unresolved (\`resolved: false\`) when you need the reviewer to answer.
   - Reply to a top-level message only when it needs an answer.
5. Return to the original working copy (\`jj edit <original>\`, or \`jj new <original>\` if it was empty and got abandoned).
6. Finish with a short summary of what you changed and replied.`;
