/**
 * pi-gerrit: code review with jj + Gerrit.
 *
 *   /gerrit-review [-b <branch>] [revset]
 *                             upload `revset` (default `<branch>@<remote>..@`) with `jj gerrit upload -r`
 *                             and start watching the uploaded changes for reviews. The target
 *                             branch is `-b`/`--branch` if given (kept for re-uploads), else the
 *                             closest ancestor bookmark tracked on the Gerrit remote.
 *   /gerrit-review -b <branch>
 *                             (while watching) re-upload the watched revset to another branch.
 *   /gerrit-review            (no args, while watching) stop the watcher.
 *   /gerrit-review --dry-run [-b <branch>] [revset]
 *                             show what would be uploaded, to which branch (and why), and which
 *                             Gerrit change each commit maps to. Nothing is pushed or watched.
 *
 * While watching, the extension polls Gerrit's REST API. When someone other than you comments
 * or votes, it injects a prompt into this session (once the agent is idle). The prompt asks the
 * agent to fix the code with `jj new` + `jj squash --into`, re-upload, and reply to or resolve
 * the threads. When every watched change is MERGED or ABANDONED, the watcher stops.
 *
 * See README.md for configuration.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseReviewArgs } from "./args.ts";
import { completeReviewArgs, loadCompletionData, reviewAutocompleteProvider } from "./complete.ts";
import { captureEnv, type ResolvedConfig, resolveConfig } from "./config.ts";
import { Gerrit } from "./gerrit.ts";
import { type BranchChoice, defaultRevset, inferBranch, upload, uploadedCommits } from "./jj.ts";
import { type Activity, buildPrompt } from "./prompt.ts";
import { deleteState, loadState, saveState, type WatchedChange, type WatchState } from "./state.ts";
import { buildThreads } from "./threads.ts";

const STATUS_KEY = "gerrit";
const TOOL_NAMES = ["gerrit_upload", "gerrit_reply"];

export default function piGerrit(pi: ExtensionAPI) {
	// Take the GERRIT_* vars out of the environment before any child process is spawned.
	captureEnv();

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

	/** Set when a saved watcher couldn't be resumed: its state is kept, so say so instead of showing nothing. */
	let resumeError: string | undefined;

	const renderStatus = () => {
		const th = ctx?.ui.theme;
		const color = (k: "accent" | "warning" | "error" | "muted", s: string) => (th ? th.fg(k as any, s) : s);
		if (!state) {
			return setStatus(resumeError ? color("error", `gerrit: watcher not resumed (${resumeError.slice(0, 60)})`) : undefined);
		}
		const all = Object.values(state.changes);
		const open = all.filter((c) => c.status === "NEW").length;
		const watching = `gerrit: watching ${open}/${all.length} open`;
		// Errors are usually transient (network, Gerrit restart) and the timer keeps going, so keep
		// "watching" in front of them.
		if (lastError) return setStatus(color("error", `${watching} · error: ${lastError.slice(0, 60)}`));
		if (dispatchInFlight) return setStatus(color("warning", `gerrit: addressing review (${open}/${all.length} open)`));
		setStatus(color("accent", watching));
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
		resumeError = undefined;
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
				pi.sendUserMessage(
					buildPrompt(state.revset || "everything between the target branch on Gerrit and @", activity, (n) => gerrit!.changeUrl(n)),
				);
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
	 * What an upload pushes and where. The branch is `override` if given, else inferred from jj
	 * (see inferBranch). With no revset, the branch is inferred from @ and the revset is everything
	 * between that branch on Gerrit and @ (e.g. `feat/nogo@gerrit..@`, see defaultRevset), worked out
	 * again on every upload so a rebase onto another branch is picked up.
	 */
	const resolveTarget = async (
		cwd: string,
		revset: string | undefined,
		c: ResolvedConfig,
		override?: BranchChoice,
	): Promise<{ revset: string; choice: BranchChoice }> => {
		const choice = override ?? (await inferBranch(cwd, revset ?? "@", c.remote, c.defaultBranch));
		return { revset: revset ?? (await defaultRevset(cwd, choice.branch, c.remote)), choice };
	};

	/**
	 * `jj gerrit upload --dry-run` plus, for each commit it would push, the Gerrit change it maps to.
	 * Looking changes up needs credentials; without them the preview still shows jj's output and
	 * the Change-Ids. Uses its own config/client so a running watcher's state is never touched.
	 */
	const previewUpload = async (cwd: string, revsetArg: string | undefined, override?: BranchChoice): Promise<string> => {
		const pcfg = await resolveConfig(cwd, { requireCredentials: false });
		const { revset, choice } = await resolveTarget(cwd, revsetArg, pcfg, override);
		const branch = choice.branch;
		const output = await upload(cwd, revset, branch, pcfg.remote, { dryRun: true });
		const commits = await uploadedCommits(cwd, revset, pcfg.reviewUrl, pcfg.remote);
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
					const found = await client.findChange(cm.changeId, branch);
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
			`Dry run of \`jj gerrit upload -r '${revset}' -b ${branch}\` (nothing pushed):`,
			"",
			output || "(no output)",
			"",
			`${commits.length} commit(s) → ${pcfg.remote} / ${branch} (${choice.source}):`,
			...lines,
			...(notes.length ? ["", ...notes] : []),
		].join("\n");
	};

	/** Upload `revsetArg` (undefined: the default, see resolveTarget), then add the uploaded changes to the watch set. */
	const uploadAndTrack = async (
		cwd: string,
		revsetArg: string | undefined,
		override?: BranchChoice,
	): Promise<{ output: string; revset: string; branch: BranchChoice; tracked: WatchedChange[]; untracked: string[] }> => {
		const { revset, choice } = await resolveTarget(cwd, revsetArg, cfg!, override);
		const branch = choice.branch;
		const output = await upload(cwd, revset, branch, cfg!.remote);
		const commits = await uploadedCommits(cwd, revset, cfg!.reviewUrl, cfg!.remote);
		const tracked: WatchedChange[] = [];
		// Commits we can't match to a Gerrit change: no usable Change-Id/Link trailer, or one Gerrit
		// didn't read (gerrit.review-url doesn't match the server's canonical web URL).
		const untracked: string[] = [];
		for (const c of commits) {
			const found = c.changeId ? await gerrit!.findChange(c.changeId, branch) : undefined;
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
		return { output, revset, branch: choice, tracked, untracked };
	};

	// ---- lifecycle -------------------------------------------------------------------------

	/** Completions for `/gerrit-review` arguments; see complete.ts. */
	const completeArgs = async (prefix: string) => {
		const cwd = state?.cwd ?? ctx?.cwd ?? process.cwd();
		const data = await loadCompletionData(cwd, cfg?.remote);
		return completeReviewArgs(prefix, { ...data, watchedRevset: state?.revset || undefined });
	};

	pi.on("session_start", async (_event, c) => {
		ctx = c;
		resumeError = undefined;
		// Keep `@` in revsets from opening the file picker. pi drops editor wrappers whenever the
		// session changes or reloads, so this is added on every session_start.
		c.ui.addAutocompleteProvider(reviewAutocompleteProvider(completeArgs));
		setToolsActive(false);
		const saved = loadState(c.sessionManager.getSessionId());
		if (!saved) return renderStatus();
		// Show the watcher straight away; resolving config runs jj and can take a moment.
		setStatus(`gerrit: resuming watcher (${Object.keys(saved.changes).length} change(s))…`);
		try {
			cfg = await resolveConfig(saved.cwd);
			gerrit = new Gerrit(cfg);
			state = saved;
			notify(`Resuming Gerrit watcher for ${Object.keys(saved.changes).length} change(s).`);
			startTimer();
		} catch (e) {
			resumeError = e instanceof Error ? e.message.split("\n")[0] : String(e);
			renderStatus();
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
			"Upload a jj revset to Gerrit and watch it for reviews (--dry-run: preview only; -b/--branch: target branch instead of inferring it; no args while watching: stop)",
		getArgumentCompletions: completeArgs,
		handler: async (args, c) => {
			ctx = c;
			let parsed: ReturnType<typeof parseReviewArgs>;
			try {
				parsed = parseReviewArgs(args);
			} catch (e) {
				c.ui.notify(e instanceof Error ? e.message : String(e), "error");
				return;
			}
			const { dryRun, branch: branchArg, revset: revsetArg } = parsed;
			const flagOverride: BranchChoice | undefined = branchArg ? { branch: branchArg, source: "set with --branch" } : undefined;
			const savedOverride: BranchChoice | undefined = state?.branch
				? { branch: state.branch, source: "set with --branch for this watcher" }
				: undefined;
			if (dryRun) {
				// Preview never starts, stops or changes the watcher. With no revset it previews what a
				// re-upload would push: the watched revset (and its --branch, if any), else the default.
				const revset = revsetArg || state?.revset || undefined;
				try {
					c.ui.notify(await previewUpload(c.cwd, revset, flagOverride ?? (revsetArg ? undefined : savedOverride)), "info");
				} catch (e) {
					c.ui.notify(e instanceof Error ? e.message : String(e), "error");
				}
				return;
			}
			if (state && !revsetArg && !branchArg) return stopWatcher("cancelled");

			// `-b X` alone while watching re-targets the watched revset. Otherwise the arguments replace
			// the watcher's revset and branch (no -b: back to inferring).
			// "" = the default revset, worked out again on every upload (see resolveTarget).
			const revset = revsetArg || state?.revset || "";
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
						...(branchArg ? { branch: branchArg } : {}),
						selfId: self._account_id,
						startedAt: new Date().toISOString(),
						changes: {},
					};
				} else {
					state.revset = revset;
					state.branch = branchArg;
				}
				setStatus(`gerrit: uploading ${revset || "the default revset"}…`);
				const { output, branch, tracked, untracked } = await uploadAndTrack(c.cwd, revset || undefined, flagOverride);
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
					`${output}\n\nWatching ${tracked.length} change(s) on ${branch.branch} (${branch.source}):\n` +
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
			"Upload jj changes to Gerrit (`jj gerrit upload -r <revset> -b <branch>`) and add the uploaded changes to the review watcher. Run it after addressing review comments. Defaults to the revset being watched, or `<branch>@<remote>..@` (everything between the target branch on Gerrit and @). The branch defaults to the watcher's --branch if one was set, else the closest ancestor bookmark tracked on the Gerrit remote; only pass `branch` if the user asked for a specific one.",
		parameters: Type.Object({
			revset: Type.Optional(Type.String({ description: "jj revset to upload; defaults to the watched revset, else <branch>@<remote>..@" })),
			branch: Type.Optional(Type.String({ description: "Gerrit branch to upload to; defaults to the watcher's branch or the inferred one" })),
		}),
		defaultActive: false,
		async execute(_id, params, _signal, _onUpdate, c) {
			if (!cfg) cfg = await resolveConfig(c.cwd);
			if (!gerrit) gerrit = new Gerrit(cfg);
			const revset = params.revset || state?.revset || undefined;
			// Per call only: the watcher's saved branch is changed with /gerrit-review, not here.
			const override: BranchChoice | undefined = params.branch
				? { branch: params.branch, source: "branch parameter" }
				: state?.branch
					? { branch: state.branch, source: "set with --branch for this watcher" }
					: undefined;
			let text: string;
			if (state) {
				const { output, revset: uploaded, branch, tracked, untracked } = await uploadAndTrack(state.cwd, revset, override);
				text = `${output}\n\nUploaded '${uploaded}' to ${branch.branch} (${branch.source}). Tracked changes: ${tracked.map((t) => t.number).join(", ")}`;
				if (untracked.length) text += `\nNot matched to a Gerrit change:\n${untracked.join("\n")}`;
			} else {
				const target = await resolveTarget(c.cwd, revset, cfg, override);
				const { branch } = target.choice;
				text = `${await upload(c.cwd, target.revset, branch, cfg.remote)}\n\nUploaded '${target.revset}' to ${branch} (${target.choice.source}).`;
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
