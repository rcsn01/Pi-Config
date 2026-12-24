import { describe, expect, it } from "vitest";
import { VerdictCard, type VerdictEntryData } from "./verdict-card.ts";

const theme: any = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	strikethrough: (text: string) => text,
	underline: (text: string) => text,
};

const data: VerdictEntryData = {
	allowed: true,
	title: "Command Review",
	reason: "risk: medium | auth: high | Writes a fixed, predictable file under /tmp, which this fits.",
	triggers: ["external-path"],
};

const click = { type: "click", button: "left", x: 0, y: 0 } as any;
const text = (card: VerdictCard, width = 200) => card.render(width).map((line) => line.trimEnd()).filter(Boolean);

describe("VerdictCard", () => {
	it("shows one line when closed", () => {
		const lines = text(new VerdictCard("e1", data, false, theme, new Set()));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("Auto review - risk: medium | auth: high | Writes a fixed");
	});

	it("says how many calls a shared review covered", () => {
		const line = (allowed: boolean) => new VerdictCard("v", { allowed, reason: "ok", calls: 4 }, false, {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		} as never, new Set()).render(100).join("");
		expect(line(true)).toContain("Auto review (4 calls) - ok");
		expect(line(false)).toContain("Auto review (4 calls, now checking each) - ok");
	});

	it("cuts the closed line to the width", () => {
		const lines = new VerdictCard("e1", data, false, theme, new Set()).render(40);
		expect(lines.filter((line) => line.trim())).toHaveLength(1);
	});

	it("opens and closes on click, and remembers it across rebuilds", () => {
		const open = new Set<string>();
		const card = new VerdictCard("e1", data, false, theme, open);
		expect(card.handleMouse(click)).toEqual({ handled: true });
		const expanded = text(card).join("\n");
		expect(expanded).toContain("Command Review");
		expect(expanded).toContain("Triggers: external-path");
		// Pi calls the renderer again on invalidate; the open state survives.
		expect(new VerdictCard("e1", data, false, theme, open).isOpen()).toBe(true);
		card.handleMouse(click);
		expect(text(card)).toHaveLength(1);
	});

	it("ignores clicks other than a left click", () => {
		const card = new VerdictCard("e1", data, false, theme, new Set());
		expect(card.handleMouse({ ...click, button: "right" })).toBeUndefined();
		expect(card.handleMouse({ ...click, type: "press" })).toBeUndefined();
		expect(card.isOpen()).toBe(false);
	});

	it("opens with Ctrl+O expansion", () => {
		expect(text(new VerdictCard("e1", data, true, theme, new Set())).join("\n")).toContain("Triggers: external-path");
	});
});
