import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/exec.ts";
import { loadCompletionData } from "../src/complete.ts";
import { inferBranch, landedImmutableConfig, upload, uploadedCommits } from "../src/jj.ts";

const env = { ...process.env, JJ_CONFIG: "/dev/null", JJ_USER: "t", JJ_EMAIL: "t@t" };
let root: string;
let work: string;

async function sh(cwd: string, ...args: string[]) {
	const r = await run("jj", ["--quiet", ...args], { cwd, env });
	if (r.code !== 0) throw new Error(`jj ${args.join(" ")}: ${r.stderr}`);
}

describe("inferBranch (jj integration)", () => {
	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "pi-gerrit-"));
		process.env.JJ_CONFIG = "/dev/null";
		process.env.JJ_USER = "t";
		process.env.JJ_EMAIL = "t@t";
		await sh(root, "git", "init", "--no-colocate", "remote");
		await sh(root, "git", "init", "work");
		work = join(root, "work");
		await sh(work, "git", "remote", "add", "gerrit", join(root, "remote/.jj/repo/store/git"));
		writeFileSync(join(work, "a"), "a");
		await sh(work, "commit", "-m", "base");
		await sh(work, "bookmark", "create", "main", "-r", "@-");
		writeFileSync(join(work, "b"), "b");
		await sh(work, "commit", "-m", "rel");
		await sh(work, "bookmark", "create", "release", "-r", "@-");
		await sh(work, "git", "push", "--remote", "gerrit", "-b", "main", "-b", "release");
		// Local-only bookmark closer to @: must be ignored.
		writeFileSync(join(work, "c"), "c");
		await sh(work, "commit", "-m", "local");
		await sh(work, "bookmark", "create", "local-only", "-r", "@-");
		writeFileSync(join(work, "d"), "d");
		await sh(work, "describe", "-m", "feature");
	});
	afterAll(() => {
		for (const k of ["JJ_CONFIG", "JJ_USER", "JJ_EMAIL"]) delete process.env[k];
		if (root) rmSync(root, { recursive: true, force: true });
	});

	const infer = async (...a: Parameters<typeof inferBranch>) => (await inferBranch(...a)).branch;

	it("finds the closest bookmark tracked on the remote", async () => {
		expect(await inferBranch(work, "@", "gerrit")).toEqual({
			branch: "release",
			source: "closest tracked bookmark release@gerrit",
		});
		expect(await infer(work, "main..@", "gerrit")).toBe("release");
		expect(await infer(work, "main", "gerrit")).toBe("main");
	});
	it("ignores untracked remote bookmarks", async () => {
		await sh(work, "bookmark", "untrack", "release", "--remote", "gerrit");
		try {
			expect(await infer(work, "@", "gerrit")).toBe("main");
		} finally {
			await sh(work, "bookmark", "track", "release", "--remote", "gerrit");
		}
	});
	it("errors when no ancestor has a tracked bookmark on that remote", async () => {
		await expect(inferBranch(work, "@", "nope")).rejects.toThrow(/no ancestor/);
		expect(await infer(work, "@", "nope", "master")).toBe("master");
	});
	it("lists remote branches and local bookmarks for completion", async () => {
		const data = await loadCompletionData(work, "gerrit");
		expect(data.branches).toEqual([
			{ name: "main", tracked: true },
			{ name: "release", tracked: true },
		]);
		expect(data.bookmarks).toEqual(["local-only", "main", "release"]);
	});

	describe("upload to a non-trunk branch", () => {
		const remoteGit = () => join(root, "remote/.jj/repo/store/git");
		/** Subject + parent of a commit in the remote's git store (loose objects only, which is all a fresh push makes). */
		const readCommit = (id: string) => {
			const raw = inflateSync(readFileSync(join(remoteGit(), "objects", id.slice(0, 2), id.slice(2)))).toString();
			const [hdr, msg] = raw.slice(raw.indexOf("\0") + 1).split("\n\n", 2);
			return { subject: msg.split("\n")[0], parent: hdr.match(/^parent (\w+)$/m)?.[1] };
		};
		const commitId = async (rev: string) => (await run("jj", ["log", "--no-graph", "-r", rev, "-T", "commit_id"], { cwd: work, env })).stdout;

		beforeAll(async () => {
			await sh(work, "config", "set", "--repo", "gerrit.default-remote", "gerrit");
			await sh(work, "config", "set", "--repo", "gerrit.review-url", "http://gerrit.example/");
		});

		it("keeps the user's immutable_heads() and adds the remote's bookmarks", async () => {
			expect(await landedImmutableConfig(work, "gerrit")).toEqual([
				"--config",
				`revset-aliases."immutable_heads()"="(builtin_immutable_heads()) | remote_bookmarks(remote=exact:\\"gerrit\\")"`,
			]);
		});

		it("only lists commits that aren't on the remote yet", async () => {
			// release@gerrit is tracked, so without the override it (and main@gerrit, as trunk() is
			// root() with no config) would count as mutable and be uploaded again.
			const commits = await uploadedCommits(work, "@", "http://gerrit.example/", "gerrit");
			expect(commits.map((c) => c.subject)).toEqual(["feature", "local"]);
		});

		it("pushes on top of the remote branch without rewriting it", async () => {
			await upload(work, "@", "release", "gerrit");
			const head = readFileSync(join(remoteGit(), "refs/for/release"), "utf8").trim();
			const feature = readCommit(head);
			const local = readCommit(feature.parent!);
			expect([feature.subject, local.subject]).toEqual(["feature", "local"]);
			// The parent of the pushed stack is release@gerrit itself, unchanged (no Link trailer added).
			expect(local.parent).toBe(await commitId("release@gerrit"));
		});
	});
});
