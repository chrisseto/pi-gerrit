import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { jj, jjConfigGet } from "./exec.ts";

interface GerritSettings {
	user?: string;
	httpPassword?: string;
	pollInterval?: number;
}

export interface ResolvedConfig {
	/** jj's gerrit.review-url, exactly as configured: the prefix of every `Link:` trailer. */
	reviewUrl: string;
	/** reviewUrl without the trailing slash, for REST calls. */
	baseUrl: string;
	project?: string;
	user: string;
	password: string;
	remote: string;
	/**
	 * jj's gerrit.default-remote-branch, if set. Optional: the target branch is inferred per upload
	 * (see inferBranch); this is only the fallback and tie-breaker.
	 */
	defaultBranch?: string;
	pollMs: number;
}

export function stateDir(): string {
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
 * The extension's env vars are taken out of `process.env` when the extension loads, so they never
 * reach a child process (the agent's bash tool, jj, git, ...). They're kept on globalThis so a
 * `/reload`, which loads the module again after the vars are gone, still sees them.
 */
const ENV_KEYS = ["GERRIT_USER", "GERRIT_HTTP_PASSWORD", "GERRIT_POLL_INTERVAL"] as const;
type GerritEnv = Partial<Record<(typeof ENV_KEYS)[number], string>>;
const ENV_STASH = Symbol.for("pi-gerrit.env");

/** Runs once per process, on first call; later calls (and reloads) reuse the stash. */
export function captureEnv(): GerritEnv {
	const g = globalThis as Record<symbol, GerritEnv | undefined>;
	if (!g[ENV_STASH]) {
		const env: GerritEnv = {};
		for (const k of ENV_KEYS) {
			env[k] = process.env[k];
			delete process.env[k];
		}
		g[ENV_STASH] = env;
	}
	return g[ENV_STASH]!;
}

function loadSettings(cwd: string): GerritSettings {
	const global = readSettingsFile(join(getAgentDir(), "settings.json"));
	const project = readSettingsFile(join(cwd, ".pi", "settings.json"));
	const env = captureEnv();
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

export const REQUIRED_JJ_KEYS = ["gerrit.default-remote", "gerrit.review-url"] as const;

const JJ_KEY_EXAMPLES: Record<(typeof REQUIRED_JJ_KEYS)[number], string> = {
	"gerrit.default-remote": "gerrit",
	"gerrit.review-url": "https://gerrit.example.com/",
};

/**
 * Where and how to push lives in jj's config, so `jj gerrit upload` run by hand (or by the agent)
 * does exactly what the extension does. No guessing: both keys must be set. The target branch is
 * inferred from jj per upload; gerrit.default-remote-branch is optional (fallback / tie-breaker).
 *
 * With `requireCredentials: false` (dry runs), missing credentials aren't an error: `user` and
 * `password` come back empty and the caller skips REST calls.
 */
export async function resolveConfig(cwd: string, opts: { requireCredentials?: boolean } = {}): Promise<ResolvedConfig> {
	const s = loadSettings(cwd);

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
	const defaultBranch = await jjConfigGet(cwd, "gerrit.default-remote-branch");
	const reviewUrl = jjCfg["gerrit.review-url"]!;

	const remotes = new Map<string, string>();
	for (const line of (await jj(cwd, ["git", "remote", "list"])).split("\n")) {
		const m = line.trim().match(/^(\S+)\s+(\S+)/);
		if (m) remotes.set(m[1], m[2]);
	}
	if (!remotes.has(remote)) {
		throw new Error(
			`gerrit.default-remote is "${remote}", but this repo has no such remote (found: ${[...remotes.keys()].join(", ") || "none"}).`,
		);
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
		defaultBranch,
		pollMs: Math.max(5, Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 30) * 1000,
	};
}
