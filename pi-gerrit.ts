/**
 * pi-gerrit: code review with jj + Gerrit.
 *
 *   /gerrit-review [revset]   upload `revset` (default `trunk()..@`) with `jj gerrit upload -r`
 *                             and start watching the uploaded changes for reviews.
 *   /gerrit-review            (no args, while watching) stop the watcher.
 *   /gerrit-review --dry-run [revset]
 *                             show what would be uploaded (`jj gerrit upload --dry-run`) and which
 *                             Gerrit change each commit maps to. Nothing is pushed or watched.
 *
 * While watching, the extension polls Gerrit's REST API. When someone other than you comments
 * or votes, it injects a prompt into this session (once the agent is idle). The prompt asks the
 * agent to fix the code with `jj new` + `jj squash --into`, re-upload, and reply to or resolve
 * the threads. When every watched change is MERGED or ABANDONED, the watcher stops.
 *
 * Where and how to push comes from jj's own config, and all three keys are required:
 *
 *   gerrit.default-remote         the jj remote to push to
 *   gerrit.default-remote-branch  the branch changes are for
 *   gerrit.review-url             Gerrit's web URL. jj then writes `Link: <review-url>/id/I...` trailers
 *                                 instead of `Change-Id`, and this extension uses it for REST calls.
 *
 * pi-side settings (env vars win over project `.pi/settings.json`, which wins over
 * `~/.pi/agent/settings.json` under the `"gerrit"` key):
 *
 *   GERRIT_USER           gerrit.user          HTTP username
 *   GERRIT_HTTP_PASSWORD  gerrit.httpPassword  HTTP password / token (Settings > HTTP Credentials)
 *   GERRIT_POLL_INTERVAL  gerrit.pollInterval  poll interval in seconds (default 30)
 *
 * The GERRIT_* env vars are removed from `process.env` when the extension loads, so neither they nor the
 * HTTP password (used only for REST calls made in this process) reach the agent's shell, jj or git.
 * Pushes use your own git/jj config unchanged.
 *
 * Watcher state lives in `<agentDir>/pi-gerrit/watchers/<sessionId>.json`, so it survives a restart
 * (resume the session with `pi -c` / `/resume`).
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// ---------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------

interface GerritSettings {
	user?: string;
	httpPassword?: string;
	pollInterval?: number;
}

interface ResolvedConfig {
	/** jj's gerrit.review-url, exactly as configured: the prefix of every `Link:` trailer. */
	reviewUrl: string;
	baseUrl: string; // reviewUrl without the trailing slash, for REST calls
	project?: string;
	user: string;
	password: string;
	remote: string;
	branch: string;
	pollMs: number;
}

const STATUS_KEY = "gerrit";
const TOOL_NAMES = ["gerrit_upload", "gerrit_reply"];

function stateDir(): string {
	return join(getAgentDir(), "pi-gerrit");
}

function readSettingsFile(path: string): GerritSettings {
	try {
		if (!existsSync(path)) return {};
		const json = JSON.parse(readFileSync(path, "utf8"));
		return (json && typeof json.gerrit === "object" && json.gerrit) || {};
	} catch {
		return {};
	}
}

/**
 * The extension's env vars, taken out of `process.env` when the extension loads so they never reach a
 * child process (the agent's bash tool, jj, git, ...). Kept on globalThis so a `/reload`
 * (which loads the module again after the vars are gone) still sees them.
 */
const ENV_KEYS = ["GERRIT_USER", "GERRIT_HTTP_PASSWORD", "GERRIT_POLL_INTERVAL"] as const;
type GerritEnv = Partial<Record<(typeof ENV_KEYS)[number], string>>;
const ENV_STASH = Symbol.for("pi-gerrit.env");

/** Runs once per process, when the module first loads; reloads reuse the stash. */
const ENV: GerritEnv = ((globalThis as any)[ENV_STASH] ??= (() => {
	const env: GerritEnv = {};
	for (const k of ENV_KEYS) {
		env[k] = process.env[k];
		delete process.env[k];
	}
	return env;
})());

function loadSettings(cwd: string): GerritSettings {
	const global = readSettingsFile(join(getAgentDir(), "settings.json"));
	const project = readSettingsFile(join(cwd, ".pi", "settings.json"));
	const env = ENV;
	const envSettings: GerritSettings = {
		user: env.GERRIT_USER,
		httpPassword: env.GERRIT_HTTP_PASSWORD,
		pollInterval: env.GERRIT_POLL_INTERVAL ? Number(env.GERRIT_POLL_INTERVAL) : undefined,
	};
	const merged: GerritSettings = { ...global };
	for (const layer of [project, envSettings]) {
		for (const [k, v] of Object.entries(layer)) if (v !== undefined && v !== "") (merged as any)[k] = v;
	}
	return merged;
}

/**
 * The Gerrit project from a git remote URL (`ssh://u@host:29418/proj`, `https://host/a/proj.git`).
 * It's only used to narrow queries and build links, so undefined is fine.
 */
export function projectFromRemoteUrl(raw: string): string | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	let path = url.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
	if (path.startsWith("a/")) path = path.slice(2);
	return path ? decodeURIComponent(path) : undefined;
}

const REQUIRED_JJ_KEYS = ["gerrit.default-remote", "gerrit.default-remote-branch", "gerrit.review-url"] as const;

// ---------------------------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------------------------

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

function run(cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<RunResult> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, signal: opts.signal, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (e) => resolve({ code: -1, stdout, stderr: stderr + String(e) }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});
}

async function jj(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
	const r = await run("jj", ["--no-pager", "--color=never", ...args], { cwd, env });
	if (r.code !== 0) throw new Error(`jj ${args.join(" ")} failed:\n${r.stderr || r.stdout}`.trim());
	return r.stdout;
}

const JJ_KEY_EXAMPLES: Record<(typeof REQUIRED_JJ_KEYS)[number], string> = {
	"gerrit.default-remote": "gerrit",
	"gerrit.default-remote-branch": "main",
	"gerrit.review-url": "https://gerrit.example.com/",
};

async function jjConfigGet(cwd: string, key: string): Promise<string | undefined> {
	const r = await run("jj", ["--no-pager", "config", "get", key], { cwd });
	return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/**
 * With `requireCredentials: false` (dry runs), missing credentials aren't an error: `user` and
 * `password` come back empty and the caller skips REST calls.
 */
async function resolveConfig(cwd: string, opts: { requireCredentials?: boolean } = {}): Promise<ResolvedConfig> {
	const s = loadSettings(cwd);

	// Where and how to push lives in jj's config, so `jj gerrit upload` run by hand (or by the agent)
	// does exactly what the extension does. No guessing: all three keys must be set.
	const jjCfg: Record<string, string | undefined> = {};
	for (const key of REQUIRED_JJ_KEYS) jjCfg[key] = await jjConfigGet(cwd, key);
	const missingJj = REQUIRED_JJ_KEYS.filter((k) => !jjCfg[k]);
	if (missingJj.length) {
		throw new Error(
			`jj config missing: ${missingJj.join(", ")}. Set them for this repo, e.g.\n` +
				missingJj.map((k) => `  jj config set --repo ${k} ${JJ_KEY_EXAMPLES[k]}`).join("\n"),
		);
	}
	const remote = jjCfg["gerrit.default-remote"]!;
	const branch = jjCfg["gerrit.default-remote-branch"]!;
	const reviewUrl = jjCfg["gerrit.review-url"]!;

	const remotes = new Map<string, string>();
	for (const line of (await jj(cwd, ["git", "remote", "list"])).split("\n")) {
		const m = line.trim().match(/^(\S+)\s+(\S+)/);
		if (m) remotes.set(m[1], m[2]);
	}
	if (!remotes.has(remote)) {
		throw new Error(`gerrit.default-remote is "${remote}", but this repo has no such remote (found: ${[...remotes.keys()].join(", ") || "none"}).`);
	}
	if (!/^https?:\/\/[^/]+/.test(reviewUrl)) throw new Error(`gerrit.review-url must be an http(s) URL, got "${reviewUrl}".`);

	if ((!s.user || !s.httpPassword) && opts.requireCredentials !== false) {
		const missing = [!s.user && "GERRIT_USER / gerrit.user", !s.httpPassword && "GERRIT_HTTP_PASSWORD / gerrit.httpPassword"]
			.filter(Boolean)
			.join(" and ");
		throw new Error(
			`Gerrit credentials missing: ${missing}. Looked in the environment pi was started with, ` +
				`${join(cwd, ".pi", "settings.json")} and ${join(getAgentDir(), "settings.json")} ("gerrit" key).`,
		);
	}
	const pollSec = Number(s.pollInterval);
	return {
		reviewUrl,
		baseUrl: reviewUrl.replace(/\/+$/, ""),
		project: projectFromRemoteUrl(remotes.get(remote)!),
		user: s.user ?? "",
		password: s.httpPassword ?? "",
		remote,
		branch,
		pollMs: Math.max(5, Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 30) * 1000,
	};
}

// ---------------------------------------------------------------------------------------------
// Gerrit REST
// ---------------------------------------------------------------------------------------------

interface AccountInfo {
	_account_id: number;
	name?: string;
	username?: string;
	email?: string;
}

interface ChangeMessageInfo {
	id: string;
	author?: AccountInfo;
	real_author?: AccountInfo;
	date: string;
	message: string;
	tag?: string;
	_revision_number?: number;
}

interface ChangeInfo {
	_number: number;
	change_id: string;
	project: string;
	branch: string;
	subject: string;
	status: "NEW" | "MERGED" | "ABANDONED";
	current_revision?: string;
	revisions?: Record<string, { _number: number }>;
	messages?: ChangeMessageInfo[];
	unresolved_comment_count?: number;
}

interface CommentInfo {
	id: string;
	path?: string;
	patch_set?: number;
	line?: number;
	range?: { start_line: number; start_character: number; end_line: number; end_character: number };
	side?: "PARENT" | "REVISION";
	in_reply_to?: string;
	message?: string;
	updated: string;
	author?: AccountInfo;
	unresolved?: boolean;
}

class Gerrit {
	constructor(private cfg: ResolvedConfig) {}

	async request<T>(method: string, path: string, body?: unknown): Promise<T> {
		const auth = Buffer.from(`${this.cfg.user}:${this.cfg.password}`).toString("base64");
		const url = `${this.cfg.baseUrl}/a/${path.replace(/^\//, "")}`;
		const res = await fetch(url, {
			method,
			headers: {
				Authorization: `Basic ${auth}`,
				Accept: "application/json",
				...(body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		}).catch((e: any) => {
			throw new Error(`Gerrit ${method} ${url}: ${e?.cause?.message ?? e?.message ?? e} (check jj's gerrit.review-url)`);
		});
		const text = await res.text();
		if (!res.ok) throw new Error(`Gerrit ${method} ${path}: HTTP ${res.status} ${text.slice(0, 500)}`);
		const json = text.replace(/^\)\]\}'\s*/, "");
		return (json ? JSON.parse(json) : undefined) as T;
	}

	self(): Promise<AccountInfo> {
		return this.request("GET", "accounts/self");
	}

	async findChange(changeId: string): Promise<ChangeInfo | undefined> {
		const q = [`change:${changeId}`, `branch:${this.cfg.branch}`];
		if (this.cfg.project) q.push(`project:${this.cfg.project}`);
		const found = await this.request<ChangeInfo[]>("GET", `changes/?q=${encodeURIComponent(q.join(" "))}`);
		// The same Change-Id may exist on several branches; prefer the configured branch, then an open one.
		return (
			found.find((c) => c.status === "NEW") ??
			found[0]
		);
	}

	change(num: number): Promise<ChangeInfo> {
		return this.request("GET", `changes/${num}?o=MESSAGES&o=CURRENT_REVISION&o=DETAILED_ACCOUNTS`);
	}

	async comments(num: number): Promise<CommentInfo[]> {
		const byPath = await this.request<Record<string, CommentInfo[]>>("GET", `changes/${num}/comments`);
		return Object.entries(byPath ?? {}).flatMap(([path, list]) => list.map((c) => ({ ...c, path })));
	}

	review(num: number, revision: string | number, input: unknown): Promise<unknown> {
		return this.request("POST", `changes/${num}/revisions/${revision}/review`, input);
	}

	changeUrl(num: number): string {
		return `${this.cfg.baseUrl}/c/${this.cfg.project ? `${this.cfg.project}/+/` : ""}${num}`;
	}
}

// ---------------------------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------------------------

interface Thread {
	root: CommentInfo;
	comments: CommentInfo[]; // chronological
	last: CommentInfo;
	unresolved: boolean;
}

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

const who = (a?: AccountInfo) => a?.name ?? a?.username ?? a?.email ?? (a ? `#${a._account_id}` : "unknown");

// ---------------------------------------------------------------------------------------------
// Watcher state
// ---------------------------------------------------------------------------------------------

interface WatchedChange {
	number: number;
	changeId: string; // Gerrit Change-Id (I...)
	jjChangeId: string;
	subject: string;
	status: ChangeInfo["status"];
	/** Newest message date we've already sent to the agent (Gerrit timestamp, sorts as a string). */
	lastSeen: string;
	/** Last-comment ids of unresolved threads already sent to the agent. */
	dispatchedThreads: string[];
}

interface WatchState {
	version: 1;
	sessionId: string;
	cwd: string;
	revset: string;
	selfId: number;
	startedAt: string;
	changes: Record<string, WatchedChange>;
}

function statePath(sessionId: string): string {
	return join(stateDir(), "watchers", `${sessionId}.json`);
}

function saveState(state: WatchState): void {
	mkdirSync(join(stateDir(), "watchers"), { recursive: true });
	writeFileSync(statePath(state.sessionId), JSON.stringify(state, null, 2));
}

function loadState(sessionId: string): WatchState | undefined {
	try {
		const s = JSON.parse(readFileSync(statePath(sessionId), "utf8"));
		return s?.version === 1 ? s : undefined;
	} catch {
		return undefined;
	}
}

function deleteState(sessionId: string): void {
	rmSync(statePath(sessionId), { force: true });
}

// ---------------------------------------------------------------------------------------------
// jj helpers
// ---------------------------------------------------------------------------------------------

// Per commit: jj change id, Change-Id trailer values, Link trailer values, the id jj would
// generate, and the subject. Tab-separated; multiple trailer values are joined with spaces.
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

interface UploadedCommit {
	jjChangeId: string;
	changeId?: string;
	subject: string;
}

/** The commits `jj gerrit upload -r <revset>` uploads: the revset plus its mutable ancestors. */
async function uploadedCommits(cwd: string, revset: string, reviewUrl: string): Promise<UploadedCommit[]> {
	const out = await jj(cwd, ["log", "--no-graph", "-r", `mutable() & ::(${revset})`, "-T", TRAILER_TEMPLATE]);
	return out
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [jjChangeId, changeIds = "", links = "", generated = "", subject = ""] = line.split("\t");
			return { jjChangeId, changeId: gerritChangeId(changeIds, links, generated, reviewUrl), subject };
		});
}

async function upload(cwd: string, revset: string, opts: { dryRun?: boolean } = {}): Promise<string> {
	// No --remote / -b: jj reads gerrit.default-remote and gerrit.default-remote-branch itself, so this
	// is exactly the command a person would run (resolveConfig has already checked both are set).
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

// ---------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------

interface Activity {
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

function buildPrompt(state: WatchState, activity: Activity[], gerrit: Gerrit): string {
	const parts: string[] = [
		"New Gerrit review activity on changes you uploaded. Handle **all** of it:",
		"",
	];
	for (const a of activity) {
		const cur = a.info.current_revision ? a.info.revisions?.[a.info.current_revision]?._number : undefined;
		parts.push(`## Change ${a.change.number}: ${a.info.subject}`);
		parts.push(`${gerrit.changeUrl(a.change.number)}  |  jj change \`${a.change.jjChangeId}\`  |  Change-Id ${a.change.changeId}  |  current patch set ${cur ?? "?"}`);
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
	parts.push(instructions(state.revset));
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

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

export default function piGerrit(pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let state: WatchState | undefined;
	let cfg: ResolvedConfig | undefined;
	let gerrit: Gerrit | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let polling = false;
	/** A review prompt is in the session and the agent hasn't settled yet. */
	let dispatchInFlight = false;
	let lastError: string | undefined;

	// `ctx` is cleared on session_shutdown, so `?.` covers the "session gone" case.
	const setStatus = (text?: string) => ctx?.ui.setStatus(STATUS_KEY, text);
	const notify = (msg: string, level: "info" | "warning" | "error" = "info") => ctx?.ui.notify(msg, level);

	const renderStatus = () => {
		if (!state) return setStatus(undefined);
		const all = Object.values(state.changes);
		const open = all.filter((c) => c.status === "NEW").length;
		const th = ctx?.ui.theme;
		const color = (k: "accent" | "warning" | "error" | "muted", s: string) => (th ? th.fg(k as any, s) : s);
		if (lastError) return setStatus(color("error", `gerrit: ${lastError.slice(0, 60)}`));
		if (dispatchInFlight) return setStatus(color("warning", `gerrit: addressing review (${open}/${all.length} open)`));
		setStatus(color("accent", `gerrit: watching ${open}/${all.length} open`));
	};

	const setToolsActive = (active: boolean) => {
		const current = new Set(pi.getActiveTools());
		for (const t of TOOL_NAMES) active ? current.add(t) : current.delete(t);
		pi.setActiveTools([...current]);
	};

	const stopWatcher = (reason: string) => {
		if (timer) clearInterval(timer);
		timer = undefined;
		if (state) deleteState(state.sessionId);
		state = undefined;
		dispatchInFlight = false;
		lastError = undefined;
		setStatus(undefined);
		setToolsActive(false);
		notify(`Gerrit watcher stopped: ${reason}`);
	};

	const isIdle = () => {
		try {
			return !!ctx && ctx.isIdle() && !ctx.hasPendingMessages();
		} catch {
			return false;
		}
	};

	const poll = async () => {
		if (polling || !state || !gerrit) return;
		polling = true;
		try {
			const activity: Activity[] = [];
			for (const change of Object.values(state.changes)) {
				if (change.status !== "NEW") continue;
				const info = await gerrit.change(change.number);
				change.status = info.status;
				change.subject = info.subject;
				if (info.status !== "NEW") continue;

				const selfId = state.selfId;
				const newMessages = (info.messages ?? []).filter(
					(m) =>
						m.date > change.lastSeen &&
						(m.real_author ?? m.author)?._account_id !== selfId &&
						m.author !== undefined && // Gerrit's own system messages have no author
						!(m.tag ?? "").startsWith("autogenerated:gerrit:newPatchSet"),
				);
				const threads = buildThreads(await gerrit.comments(change.number));
				const pendingThreads = threads.filter((t) => t.unresolved && t.last.author?._account_id !== selfId);
				const freshThreads = pendingThreads.filter((t) => !change.dispatchedThreads.includes(t.last.id));
				if (newMessages.length || freshThreads.length) activity.push({ change, info, newMessages, pendingThreads });
			}
			lastError = undefined;

			if (Object.values(state.changes).every((c) => c.status !== "NEW")) {
				const summary = Object.values(state.changes)
					.map((c) => `${c.number} ${c.status.toLowerCase()}`)
					.join(", ");
				saveState(state);
				stopWatcher(`all changes closed (${summary})`);
				return;
			}

			if (activity.length && !dispatchInFlight && isIdle()) {
				for (const a of activity) {
					const newest = (a.info.messages ?? []).reduce((acc, m) => (m.date > acc ? m.date : acc), a.change.lastSeen);
					a.change.lastSeen = newest;
					a.change.dispatchedThreads = a.pendingThreads.map((t) => t.last.id);
				}
				dispatchInFlight = true;
				saveState(state);
				pi.sendUserMessage(buildPrompt(state, activity, gerrit));
			} else {
				saveState(state);
			}
		} catch (e) {
			lastError = e instanceof Error ? e.message.split("\n")[0] : String(e);
		} finally {
			polling = false;
			renderStatus();
		}
	};

	const startTimer = () => {
		if (timer) clearInterval(timer);
		timer = setInterval(() => void poll(), cfg!.pollMs);
		setToolsActive(true);
		renderStatus();
		void poll();
	};

	/**
	 * `jj gerrit upload --dry-run` plus, for each commit it would push, the Gerrit change it maps to.
	 * Looking changes up needs credentials; without them the preview still shows jj's output and
	 * the Change-Ids. Uses its own config/client so a running watcher's state is never touched.
	 */
	const previewUpload = async (cwd: string, revset: string): Promise<string> => {
		const pcfg = await resolveConfig(cwd, { requireCredentials: false });
		const output = await upload(cwd, revset, { dryRun: true });
		const commits = await uploadedCommits(cwd, revset, pcfg.reviewUrl);
		const client = pcfg.user && pcfg.password ? new Gerrit(pcfg) : undefined;
		const lines: string[] = [];
		let lookupError: string | undefined;
		for (const cm of commits) {
			const head = `  ${cm.jjChangeId.slice(0, 12)} ${cm.subject || "(no description)"}`;
			if (!cm.changeId) {
				lines.push(`${head}\n      no Gerrit change id (has a Link/Change-Id trailer that doesn't match gerrit.review-url)`);
				continue;
			}
			let where = "";
			if (client && !lookupError) {
				try {
					const found = await client.findChange(cm.changeId);
					where = found
						? ` → updates ${found._number} (${found.status.toLowerCase()}) ${client.changeUrl(found._number)}`
						: " → new change";
				} catch (e) {
					lookupError = e instanceof Error ? e.message.split("\n")[0] : String(e);
				}
			}
			lines.push(`${head}\n      ${cm.changeId}${where}`);
		}
		const notes: string[] = [];
		if (!client) notes.push("Gerrit credentials not set, so existing changes weren't looked up.");
		if (lookupError) notes.push(`Gerrit lookup failed: ${lookupError}`);
		return [
			`Dry run of \`jj gerrit upload -r '${revset}'\` (nothing pushed):`,
			"",
			output || "(no output)",
			"",
			`${commits.length} commit(s) → ${pcfg.remote} / ${pcfg.branch}:`,
			...lines,
			...(notes.length ? ["", ...notes] : []),
		].join("\n");
	};

	/** Upload `revset`, then add the uploaded changes to the watch set. */
	const uploadAndTrack = async (
		cwd: string,
		revset: string,
	): Promise<{ output: string; tracked: WatchedChange[]; untracked: string[] }> => {
		const output = await upload(cwd, revset);
		const commits = await uploadedCommits(cwd, revset, cfg!.reviewUrl);
		const tracked: WatchedChange[] = [];
		// Commits we can't match to a Gerrit change: no usable Change-Id/Link trailer, or one Gerrit
		// didn't read (gerrit.review-url doesn't match the server's canonical web URL).
		const untracked: string[] = [];
		for (const c of commits) {
			const found = c.changeId ? await gerrit!.findChange(c.changeId) : undefined;
			if (!c.changeId || !found) {
				untracked.push(`${c.jjChangeId.slice(0, 12)} ${c.subject}${c.changeId ? ` (${c.changeId} not found on Gerrit)` : " (no Gerrit change id)"}`);
				continue;
			}
			const existing = state!.changes[String(found._number)];
			// New changes: messages from before we started watching don't trigger anything
			// (unresolved threads that predate them still do).
			const info = existing ? found : await gerrit!.change(found._number);
			const lastSeen = existing?.lastSeen ?? (info.messages ?? []).reduce((a, m) => (m.date > a ? m.date : a), "");
			const wc: WatchedChange = {
				number: info._number,
				changeId: c.changeId,
				jjChangeId: c.jjChangeId,
				subject: info.subject,
				status: info.status,
				lastSeen,
				dispatchedThreads: existing?.dispatchedThreads ?? [],
			};
			state!.changes[String(info._number)] = wc;
			tracked.push(wc);
		}
		saveState(state!);
		return { output, tracked, untracked };
	};

	// ---- lifecycle -------------------------------------------------------------------------

	pi.on("session_start", async (_event, c) => {
		ctx = c;
		setToolsActive(false);
		const saved = loadState(c.sessionManager.getSessionId());
		if (!saved) return;
		try {
			cfg = await resolveConfig(saved.cwd);
			gerrit = new Gerrit(cfg);
			state = saved;
			notify(`Resuming Gerrit watcher for ${Object.keys(saved.changes).length} change(s).`);
			startTimer();
		} catch (e) {
			notify(`Could not resume Gerrit watcher: ${e instanceof Error ? e.message : e}`, "error");
		}
	});

	pi.on("session_shutdown", async () => {
		// Keep the state file so the watcher resumes with the session.
		if (timer) clearInterval(timer);
		timer = undefined;
		ctx = undefined;
	});

	pi.on("agent_settled", async () => {
		if (!dispatchInFlight) return;
		dispatchInFlight = false;
		renderStatus();
		// Look again right away: activity may have come in while the agent was working.
		void poll();
	});

	// ---- command ---------------------------------------------------------------------------

	pi.registerCommand("gerrit-review", {
		description:
			"Upload a jj revset to Gerrit and watch it for reviews (--dry-run: preview only; no args while watching: stop)",
		handler: async (args, c) => {
			ctx = c;
			const { dryRun, revset: revsetArg } = parseReviewArgs(args);
			if (dryRun) {
				// Preview never starts, stops or changes the watcher. With no revset it previews what a
				// re-upload would push: the watched revset if there is one, else the default.
				const revset = revsetArg || state?.revset || "trunk()..@";
				try {
					c.ui.notify(await previewUpload(c.cwd, revset), "info");
				} catch (e) {
					c.ui.notify(e instanceof Error ? e.message : String(e), "error");
				}
				return;
			}
			if (state && !revsetArg) return stopWatcher("cancelled");

			const revset = revsetArg || "trunk()..@";
			try {
				cfg = await resolveConfig(c.cwd);
				gerrit = new Gerrit(cfg);
				if (!state) {
					const self = await gerrit.self();
					state = {
						version: 1,
						sessionId: c.sessionManager.getSessionId(),
						cwd: c.cwd,
						revset,
						selfId: self._account_id,
						startedAt: new Date().toISOString(),
						changes: {},
					};
				} else {
					state.revset = revset;
				}
				setStatus(`gerrit: uploading ${revset}…`);
				const { output, tracked, untracked } = await uploadAndTrack(c.cwd, revset);
				const untrackedNote = untracked.length
					? `\n\nNot watched (can't match to a Gerrit change; check gerrit.review-url matches Gerrit's canonical web URL):\n` +
						untracked.map((u) => `  ${u}`).join("\n")
					: "";
				if (!Object.keys(state.changes).length) {
					stopWatcher("no changes were found on Gerrit after the upload");
					c.ui.notify((output || "Nothing uploaded.") + untrackedNote, "warning");
					return;
				}
				c.ui.notify(
					`${output}\n\nWatching ${tracked.length} change(s):\n` +
						tracked.map((t) => `  ${t.number} ${t.subject}  ${gerrit!.changeUrl(t.number)}`).join("\n") +
						untrackedNote,
					untracked.length ? "warning" : "info",
				);
				startTimer();
			} catch (e) {
				if (state && !Object.keys(state.changes).length) {
					deleteState(state.sessionId);
					state = undefined;
				}
				renderStatus();
				c.ui.notify(e instanceof Error ? e.message : String(e), "error");
			}
		},
	});

	// ---- tools -----------------------------------------------------------------------------

	pi.registerTool({
		name: "gerrit_upload",
		label: "Gerrit upload",
		description:
			"Upload jj changes to Gerrit (`jj gerrit upload -r <revset>`) and add the uploaded changes to the review watcher. Run it after addressing review comments. Defaults to the revset being watched.",
		parameters: Type.Object({
			revset: Type.Optional(Type.String({ description: "jj revset to upload; defaults to the watched revset" })),
		}),
		defaultActive: false,
		async execute(_id, params, _signal, _onUpdate, c) {
			if (!cfg) cfg = await resolveConfig(c.cwd);
			if (!gerrit) gerrit = new Gerrit(cfg);
			const revset = params.revset || state?.revset || "trunk()..@";
			let text: string;
			if (state) {
				const { output, tracked, untracked } = await uploadAndTrack(state.cwd, revset);
				text = `${output}\n\nTracked changes: ${tracked.map((t) => t.number).join(", ")}`;
				if (untracked.length) text += `\nNot matched to a Gerrit change:\n${untracked.join("\n")}`;
			} else {
				text = await upload(c.cwd, revset);
			}
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.registerTool({
		name: "gerrit_reply",
		label: "Gerrit reply",
		description:
			"Reply to and/or resolve Gerrit comment threads on one change, and optionally post a change-level message. " +
			"To resolve a thread you fixed with code, pass resolved=true with no message (it posts \"Done\"). Write a real message only when a response is needed.",
		parameters: Type.Object({
			change: Type.Number({ description: "Gerrit change number" }),
			message: Type.Optional(Type.String({ description: "Optional top-level message for the change" })),
			replies: Type.Optional(
				Type.Array(
					Type.Object({
						comment_id: Type.String({ description: "id of the comment to reply to (the last comment in the thread)" }),
						message: Type.Optional(Type.String({ description: "Reply text; defaults to \"Done\"" })),
						resolved: Type.Boolean({ description: "true to resolve the thread, false to leave it open for the reviewer" }),
					}),
				),
			),
		}),
		defaultActive: false,
		async execute(_id, params, _signal, _onUpdate, c) {
			if (!cfg) cfg = await resolveConfig(c.cwd);
			if (!gerrit) gerrit = new Gerrit(cfg);
			const replies = params.replies ?? [];
			if (!replies.length && !params.message) throw new Error("Nothing to post: give replies and/or message.");

			const all = replies.length ? await gerrit.comments(params.change) : [];
			const byId = new Map(all.map((cm) => [cm.id, cm]));
			// Post each reply on the patch set of the comment it answers.
			const byPatchSet = new Map<string, Record<string, unknown[]>>();
			for (const r of replies) {
				const parent = byId.get(r.comment_id);
				if (!parent) throw new Error(`Comment ${r.comment_id} not found on change ${params.change}`);
				const ps = String(parent.patch_set ?? "current");
				const files = byPatchSet.get(ps) ?? {};
				(files[parent.path!] ??= []).push({
					in_reply_to: parent.id,
					message: r.message?.trim() || "Done",
					unresolved: !r.resolved,
					...(parent.line !== undefined ? { line: parent.line } : {}),
					...(parent.range ? { range: parent.range } : {}),
					...(parent.side ? { side: parent.side } : {}),
				});
				byPatchSet.set(ps, files);
			}

			const posted: string[] = [];
			let messageSent = false;
			for (const [ps, comments] of byPatchSet) {
				const input: Record<string, unknown> = { comments, drafts: "KEEP" };
				if (params.message && !messageSent && ps === "current") {
					input.message = params.message;
					messageSent = true;
				}
				await gerrit.review(params.change, ps, input);
				posted.push(`patch set ${ps}: ${Object.values(comments).flat().length} repl(ies)`);
			}
			if (params.message && !messageSent) {
				await gerrit.review(params.change, "current", { message: params.message });
				posted.push("change-level message");
			}
			// Our replies are now the last comment in each thread, so they won't trigger a new prompt.
			return { content: [{ type: "text", text: `Posted to change ${params.change}: ${posted.join("; ")}` }], details: undefined };
		},
	});
}
