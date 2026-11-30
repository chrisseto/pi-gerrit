import { describe, expect, it } from "vitest";
import { parseReviewArgs } from "../src/args.ts";
import { projectFromRemoteUrl } from "../src/config.ts";
import { gerritChangeId, pickBranch } from "../src/jj.ts";
import { buildThreads } from "../src/threads.ts";

describe("parseReviewArgs", () => {
	it.each([
		["", false, ""],
		["--dry-run", true, ""],
		["-n @-", true, "@-"],
		["trunk()..@ --dry-run", true, "trunk()..@"],
		['trunk()..@ ~ description("a  b")', false, 'trunk()..@ ~ description("a  b")'],
		["foo--dry-run", false, "foo--dry-run"],
		["x | -n", true, "x |"],
	])("%j", (raw, dryRun, revset) => {
		expect(parseReviewArgs(raw)).toEqual({ dryRun, revset });
	});

	it.each([
		["-b release", "release", ""],
		["--branch release trunk()..@", "release", "trunk()..@"],
		["trunk()..@ --branch=stable/1.2", "stable/1.2", "trunk()..@"],
		["-n -b main @-", "main", "@-"],
		["foo-b bar", undefined, "foo-b bar"],
	])("branch %j", (raw, branch, revset) => {
		const r = parseReviewArgs(raw);
		expect(r.branch).toBe(branch);
		expect(r.revset).toBe(revset);
	});
	it.each(["-b", "@ --branch", "-b -n", "-b a -b b", "--branch="])("rejects %j", (raw) => {
		expect(() => parseReviewArgs(raw)).toThrow(/--branch/);
	});
});

describe("gerritChangeId", () => {
	const id = `I${"a".repeat(40)}`;
	const id2 = `I${"b".repeat(40)}`;
	const generated = `Change-Id: I${"c".repeat(40)}`;
	const url = "http://gerrit.example/";

	it("prefers an explicit Change-Id", () => {
		expect(gerritChangeId(id, `${url}id/${id2}`, generated, url)).toBe(id);
	});
	it("reads a Link under <review-url>/id/", () => {
		expect(gerritChangeId("", `${url}id/${id2}`, generated, url)).toBe(id2);
		expect(gerritChangeId("", `${url}id/${id2}`, generated, "http://gerrit.example")).toBe(id2);
	});
	it("falls back to the id jj generates when there are no trailers", () => {
		expect(gerritChangeId("", "", generated, url)).toBe(`I${"c".repeat(40)}`);
	});
	it("returns undefined for a commit with only an unrelated Link (jj adds nothing)", () => {
		expect(gerritChangeId("", "https://other/x", generated, url)).toBeUndefined();
		expect(gerritChangeId("", `https://elsewhere/id/${id2}`, generated, url)).toBeUndefined();
	});
});

describe("projectFromRemoteUrl", () => {
	it.each([
		["ssh://me@gerrit.example:29418/pi-gerrit", "pi-gerrit"],
		["https://gerrit.example/a/foo/bar.git", "foo/bar"],
		["http://localhost:8080/p", "p"],
		["not a url", undefined],
	])("%s", (raw, project) => {
		expect(projectFromRemoteUrl(raw)).toBe(project);
	});
});

describe("buildThreads", () => {
	it("groups replies under their root and takes state from the last comment", () => {
		const threads = buildThreads([
			{ id: "1", updated: "2026-01-01 00:00:00", unresolved: true, path: "x", message: "fix" },
			{ id: "2", in_reply_to: "1", updated: "2026-01-02 00:00:00", unresolved: false, path: "x", message: "Done" },
			{ id: "3", updated: "2026-01-01 00:00:00", unresolved: true, path: "y" },
		]);
		expect(threads.map((t) => [t.root.id, t.last.id, t.unresolved])).toEqual([
			["1", "2", false],
			["3", "3", true],
		]);
	});
});

describe("pickBranch", () => {
	const pick = (...a: Parameters<typeof pickBranch>) => pickBranch(...a).branch;
	it("takes the only bookmark, and says where it came from", () => {
		expect(pickBranch([["release"]], "gerrit", "@")).toEqual({
			branch: "release",
			source: "closest tracked bookmark release@gerrit",
		});
		expect(pick([["main"], ["main"]], "gerrit", "@")).toBe("main");
	});
	it("falls back to gerrit.default-remote-branch when nothing is found", () => {
		expect(pickBranch([], "gerrit", "@", "master")).toEqual({
			branch: "master",
			source: "gerrit.default-remote-branch; no ancestor has a bookmark tracked on gerrit",
		});
		expect(() => pickBranch([], "gerrit", "@")).toThrow(/no ancestor/);
	});
	it("breaks ties with gerrit.default-remote-branch, else errors", () => {
		expect(pickBranch([["main", "release"]], "gerrit", "@", "main")).toEqual({
			branch: "main",
			source: "gerrit.default-remote-branch, breaking a tie between main, release",
		});
		expect(pick([["main"], ["release"]], "gerrit", "@", "release")).toBe("release");
		expect(() => pickBranch([["main", "release"]], "gerrit", "@", "other")).toThrow(/main, release/);
		expect(() => pickBranch([["main"], ["release"]], "gerrit", "@")).toThrow(/several/);
	});
	it("prefers a single inferred bookmark over the default", () => {
		expect(pick([["release"]], "gerrit", "@", "main")).toBe("release");
	});
});
