import { describe, expect, it, vi } from "vitest";
import childContextWindowExtension, { CONTEXT_WINDOW_FLAG } from "./child-context-window.ts";

function start(flag: string | undefined, catalogueWindow: number) {
	let handler!: (event: unknown, ctx: unknown) => Promise<void>;
	let thinkingLevel = "high";
	const pi = {
		registerFlag: vi.fn(),
		getFlag: (name: string) => name === CONTEXT_WINDOW_FLAG ? flag : undefined,
		on: (_name: string, callback: typeof handler) => { handler = callback; },
		getThinkingLevel: () => thinkingLevel,
		setThinkingLevel: vi.fn((level: string) => { thinkingLevel = level; }),
		// Pi resets thinking to its own default on every model switch.
		setModel: vi.fn(async () => { thinkingLevel = "medium"; return true; }),
	};
	childContextWindowExtension(pi as any);
	const model = { provider: "openai", id: "test-model", name: "Test", contextWindow: catalogueWindow };
	return { pi, model, run: () => handler({}, { model }), thinking: () => thinkingLevel };
}

describe("child context window", () => {
	it("applies a smaller window and keeps the launch thinking level", async () => {
		const h = start("200000", 1_000_000);
		await h.run();
		expect(h.pi.setModel).toHaveBeenCalledExactlyOnceWith({ ...h.model, contextWindow: 200_000 });
		expect(h.thinking()).toBe("high");
	});

	it.each([
		["the flag is absent", undefined, 1_000_000],
		["the window already matches", "200000", 200_000],
		["the request exceeds the model maximum", "1000000", 200_000],
	])("leaves the model alone when %s", async (_name, flag, catalogueWindow) => {
		const h = start(flag, catalogueWindow);
		await h.run();
		expect(h.pi.setModel).not.toHaveBeenCalled();
	});

	it("uses the request when the model declares no window", async () => {
		const h = start("200000", 0);
		await h.run();
		expect(h.pi.setModel).toHaveBeenCalledWith({ ...h.model, contextWindow: 200_000 });
	});

	it("rejects a malformed flag", async () => {
		await expect(start("200k", 1_000_000).run()).rejects.toThrow(/positive integer/);
	});
});
