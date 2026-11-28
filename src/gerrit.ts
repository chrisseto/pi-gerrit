import type { ResolvedConfig } from "./config.ts";

export interface AccountInfo {
	_account_id: number;
	name?: string;
	username?: string;
	email?: string;
}

export interface ChangeMessageInfo {
	id: string;
	author?: AccountInfo;
	real_author?: AccountInfo;
	date: string;
	message: string;
	tag?: string;
	_revision_number?: number;
}

export interface ChangeInfo {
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

export interface CommentInfo {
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

export const who = (a?: AccountInfo) => a?.name ?? a?.username ?? a?.email ?? (a ? `#${a._account_id}` : "unknown");

/** A minimal Gerrit REST client (HTTP basic auth against `/a/`). */
export class Gerrit {
	constructor(private cfg: Pick<ResolvedConfig, "baseUrl" | "user" | "password" | "branch" | "project">) {}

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

	/** The change with this Change-Id on the target branch (and project, when known). Prefers an open one. */
	async findChange(changeId: string): Promise<ChangeInfo | undefined> {
		const q = [`change:${changeId}`, `branch:${this.cfg.branch}`];
		if (this.cfg.project) q.push(`project:${this.cfg.project}`);
		const found = await this.request<ChangeInfo[]>("GET", `changes/?q=${encodeURIComponent(q.join(" "))}`);
		return found.find((c) => c.status === "NEW") ?? found[0];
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
