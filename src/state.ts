import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./config.ts";
import type { ChangeInfo } from "./gerrit.ts";

export interface WatchedChange {
	number: number;
	/** Gerrit Change-Id (I...). */
	changeId: string;
	jjChangeId: string;
	subject: string;
	status: ChangeInfo["status"];
	/** Newest message date already sent to the agent (Gerrit timestamp, sorts as a string). */
	lastSeen: string;
	/** Last-comment ids of unresolved threads already sent to the agent. */
	dispatchedThreads: string[];
}

export interface WatchState {
	version: 1;
	sessionId: string;
	cwd: string;
	revset: string;
	/** Target branch set with `/gerrit-review --branch`; re-uploads use it instead of inferring. */
	branch?: string;
	selfId: number;
	startedAt: string;
	changes: Record<string, WatchedChange>;
}

/** Watcher state is per pi session, in `<agentDir>/pi-gerrit/watchers/<sessionId>.json`. */
function statePath(sessionId: string): string {
	return join(stateDir(), "watchers", `${sessionId}.json`);
}

export function saveState(state: WatchState): void {
	mkdirSync(join(stateDir(), "watchers"), { recursive: true });
	writeFileSync(statePath(state.sessionId), JSON.stringify(state, null, 2));
}

export function loadState(sessionId: string): WatchState | undefined {
	try {
		const s = JSON.parse(readFileSync(statePath(sessionId), "utf8"));
		return s?.version === 1 ? s : undefined;
	} catch {
		return undefined;
	}
}

export function deleteState(sessionId: string): void {
	rmSync(statePath(sessionId), { force: true });
}
