import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { locatePrompts, promptAbove, renderHeaderLine } from "./prompt-rows.ts";

const plain = { arrow: (text: string) => text, background: (text: string) => text };

describe("locatePrompts", () => {
	it("tells prompts apart by their whole block when first lines are identical", () => {
		const first = ["pad", "alpha", "pad"];
		const second = ["pad", "beta", "pad"];
		const lines = ["intro", "pad", "beta?", ...first, "reply", ...second, "end"];

		expect(locatePrompts(lines, [
			{ lines: first, text: "alpha" },
			{ lines: second, text: "beta" },
		])).toEqual([
			{ row: 3, text: "alpha" },
			{ row: 7, text: "beta" },
		]);
	});

	it("keeps identical prompts at their own rows", () => {
		const block = ["pad", "yes", "pad"];
		const lines = [...block, "reply", ...block];

		expect(locatePrompts(lines, [
			{ lines: block, text: "yes" },
			{ lines: block, text: "yes" },
		]).map((prompt) => prompt.row)).toEqual([0, 4]);
	});

	it("skips blocks that are missing or empty", () => {
		expect(locatePrompts(["a", "b"], [
			{ lines: [], text: "empty" },
			{ lines: ["missing"], text: "missing" },
			{ lines: ["b"], text: "b" },
		])).toEqual([{ row: 1, text: "b" }]);
	});
});

describe("promptAbove", () => {
	const prompts = [{ row: 2, text: "first" }, { row: 20, text: "second" }];

	it("picks the newest prompt starting above the viewport", () => {
		expect(promptAbove(prompts, 30)?.text).toBe("second");
		expect(promptAbove(prompts, 21)?.text).toBe("second");
	});

	it("moves to the previous prompt once the newer one is on screen", () => {
		expect(promptAbove(prompts, 20)?.text).toBe("first");
		expect(promptAbove(prompts, 3)?.text).toBe("first");
	});

	it("returns nothing when no prompt starts above the viewport", () => {
		expect(promptAbove(prompts, 2)).toBeUndefined();
		expect(promptAbove([], 10)).toBeUndefined();
	});
});

describe("renderHeaderLine", () => {
	it("fills the row and collapses the prompt to one line", () => {
		const line = renderHeaderLine("fix\n  the   bug", 30, plain);
		expect(line.startsWith(" ↑ fix the bug")).toBe(true);
		expect(visibleWidth(line)).toBe(30);
	});

	it("truncates long prompts to the width", () => {
		const line = renderHeaderLine("x".repeat(100), 20, plain);
		expect(visibleWidth(line)).toBe(20);
		expect(line).toContain("…");
	});

	it("renders nothing at zero width", () => {
		expect(renderHeaderLine("text", 0, plain)).toBe("");
	});
});
