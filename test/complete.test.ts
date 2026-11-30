import { describe, expect, it } from "vitest";
import { type CompletionData, completeReviewArgs } from "../src/complete.ts";

const data: CompletionData = {
	remote: "gerrit",
	branches: [
		{ name: "stable", tracked: false },
		{ name: "main", tracked: true },
		{ name: "release", tracked: true },
	],
	bookmarks: ["feature", "main"],
};
const values = (text: string, d: CompletionData = data) => completeReviewArgs(text, d)?.map((i) => i.value) ?? null;

describe("completeReviewArgs", () => {
	it("offers revsets, bookmarks and flags on empty input", () => {
		expect(values("")).toEqual(["trunk()..@ ", "@ ", "@- ", "feature ", "main ", "--dry-run ", "--branch "]);
	});
	it("puts the watched revset first", () => {
		expect(values("", { ...data, watchedRevset: "feature" })?.slice(0, 2)).toEqual(["feature ", "trunk()..@ "]);
	});
	it("filters revsets by the last word, keeping what came before", () => {
		expect(values("-n tr")).toEqual(["-n trunk()..@ "]);
		expect(values("-n f")).toEqual(["-n feature "]);
	});
	it("completes flags, by name or alias, skipping ones already given", () => {
		expect(values("--d")).toEqual(["--dry-run "]);
		expect(values("-b")).toEqual(["--branch "]);
		expect(values("-")).toEqual(["--dry-run ", "--branch "]);
		expect(values("-n -")).toEqual(["-n --branch "]);
		expect(values("--branch=main -")).toEqual(["--branch=main --dry-run "]);
	});
	it("completes branches after -b / --branch, tracked first", () => {
		const items = completeReviewArgs("-n -b ", data)!;
		expect(items.map((i) => i.value)).toEqual(["-n -b main ", "-n -b release ", "-n -b stable "]);
		expect(items.map((i) => i.description)).toEqual(["tracked on gerrit", "tracked on gerrit", "untracked on gerrit"]);
		expect(values("--branch re")).toEqual(["--branch release "]);
		expect(values("@ --branch=s")).toEqual(["@ --branch=stable "]);
	});
	it("returns null when nothing matches", () => {
		expect(values("-b nope")).toBeNull();
		expect(values("--x")).toBeNull();
		expect(values("zzz")).toBeNull();
	});
});
