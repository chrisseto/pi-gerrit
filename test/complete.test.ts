import { describe, expect, it } from "vitest";
import {
	type CompletionData,
	completeReviewArgs,
	reviewArgumentText,
	reviewAutocompleteProvider,
} from "../src/complete.ts";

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
		expect(values("")).toEqual(["@ ", "@- ", "feature ", "main ", "--dry-run ", "--branch "]);
	});
	it("puts the watched revset first", () => {
		expect(values("", { ...data, watchedRevset: "feature" })?.slice(0, 2)).toEqual(["feature ", "@ "]);
	});
	it("filters revsets by the last word, keeping what came before", () => {
		expect(values("-n @-")).toEqual(["-n @- "]);
		expect(values("-n tr")).toBeNull();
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

describe("reviewArgumentText", () => {
	it.each([
		["/gerrit-review @", "@"],
		["  /gerrit-review -n @-", "-n @-"],
		["/gerrit-review ", ""],
		["/gerrit-review:2 @", "@"],
		["/gerrit-review", undefined],
		["/gerrit-reviewer @", undefined],
		["look at @src/x.ts", undefined],
		["/other @", undefined],
	])("%j", (text, args) => {
		expect(reviewArgumentText(text)).toBe(args);
	});
});

describe("reviewAutocompleteProvider", () => {
	// Stand-in for pi's built-in provider: it answers any `@word` with a file, like the real one.
	const fileItem = { value: "@README.md", label: "README.md" };
	const builtIn = {
		triggerCharacters: ["#"],
		getSuggestions: async (lines: string[], line: number, col: number) =>
			/(^|\s)@\S*$/.test(lines[line].slice(0, col)) ? { items: [fileItem], prefix: "@" } : null,
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines: ["built-in applied"], cursorLine, cursorCol }),
		shouldTriggerFileCompletion: () => false,
	};
	const provider = reviewAutocompleteProvider(async (args) => completeReviewArgs(args, data))(builtIn as any);
	const signal = new AbortController().signal;
	const suggest = (text: string) => provider.getSuggestions([text], 0, text.length, { signal });

	it("answers @ in /gerrit-review arguments with revsets, not files", async () => {
		const s = await suggest("/gerrit-review @");
		expect(s?.prefix).toBe("@");
		expect(s?.items.map((i) => i.value)).toEqual(["@ ", "@- "]);
		expect(s?.items).not.toContainEqual(fileItem);
	});
	it("returns nothing (no file picker) when no revset matches", async () => {
		expect(await suggest("/gerrit-review @zzz")).toBeNull();
	});
	it("leaves everything outside /gerrit-review to the built-in provider", async () => {
		expect(await suggest("look at @")).toEqual({ items: [fileItem], prefix: "@" });
		expect(await suggest("/other @")).toEqual({ items: [fileItem], prefix: "@" });
		expect(provider.triggerCharacters).toEqual(["#"]);
	});
	it("inserts its own items as plain text, and defers on the built-in's", async () => {
		const text = "/gerrit-review -n @";
		const s = (await suggest(text))!;
		const applied = provider.applyCompletion([text], 0, text.length, s.items[0], s.prefix);
		expect(applied).toEqual({ lines: ["/gerrit-review -n @ "], cursorLine: 0, cursorCol: "/gerrit-review -n @ ".length });
		expect(provider.applyCompletion(["look at @"], 0, 9, fileItem, "@").lines).toEqual(["built-in applied"]);
	});
	it("lets Tab through inside the arguments, and defers elsewhere", () => {
		expect(provider.shouldTriggerFileCompletion!(["/gerrit-review @"], 0, 16)).toBe(true);
		expect(provider.shouldTriggerFileCompletion!(["hello"], 0, 5)).toBe(false);
	});
});
