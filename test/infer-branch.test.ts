import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/exec.ts";
import { inferBranch } from "../src/jj.ts";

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
});
