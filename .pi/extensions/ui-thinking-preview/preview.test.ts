import { describe, expect, it } from "vitest";
import { MAX_PREVIEW_CHARS, thinkingPreview, thinkingRuns } from "./preview.ts";

describe("thinkingRuns", () => {
	it("groups consecutive thinking blocks and skips empty runs, like pi", () => {
		expect(thinkingRuns([
			{ type: "thinking", thinking: "  first  " },
			{ type: "thinking", thinking: "second" },
			{ type: "text" },
			{ type: "thinking", thinking: "   " },
			{ type: "toolCall" },
			{ type: "thinking", thinking: "" },
			{ type: "thinking", thinking: "third" },
		])).toEqual([["first", "second"], ["third"]]);
	});

	it("returns no runs without thinking", () => {
		expect(thinkingRuns([{ type: "text" }, { type: "toolCall" }])).toEqual([]);
	});
});

describe("thinkingPreview", () => {
	it("uses the first sentence of the newest block", () => {
		expect(thinkingPreview([
			"Old block.",
			"The server starts each shell through `tty::new`, so a taken-over terminal has no parent. Next I'm checking the PTY loop.",
		])).toBe("The server starts each shell through tty::new, so a taken-over terminal has no parent.");
	});

	it("uses a leading bold or heading title as it is", () => {
		expect(thinkingPreview(["**Checking the cache prefix**\n\nThe compaction request starts with a second system message."]))
			.toBe("Checking the cache prefix");
		expect(thinkingPreview(["## Reading the PTY loop\nIt owns the file descriptor."])).toBe("Reading the PTY loop");
	});

	it("does not end a sentence at dots inside names, versions, or paths", () => {
		expect(thinkingPreview(["I'm reading src/main.rs and pi 1.10.0 next. Then the tests."]))
			.toBe("I'm reading src/main.rs and pi 1.10.0 next.");
	});

	it("keeps a single unpunctuated paragraph whole and flattens markdown", () => {
		expect(thinkingPreview(["- Look at [the docs](https://x.example) for _registerToolRenderer_\nand its options"]))
			.toBe("Look at the docs for registerToolRenderer and its options");
	});

	it("cuts long previews at a word boundary", () => {
		const preview = thinkingPreview([`${"word ".repeat(60)}end.`]);
		expect(preview.length).toBeLessThanOrEqual(MAX_PREVIEW_CHARS);
		expect(preview.endsWith("word…")).toBe(true);
	});

	it("is empty for an empty run", () => {
		expect(thinkingPreview([])).toBe("");
	});
});
