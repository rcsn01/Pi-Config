import { describe, expect, it, vi } from "vitest";
import sessionNaming from "./index.ts";

function harness(initialName?: string, inputValue?: string) {
	let name = initialName;
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const pi = {
		on: vi.fn(),
		registerCommand: (id: string, command: any) => { commands.set(id, command); },
		getSessionName: () => name,
		setSessionName: vi.fn((next: string) => { name = next; }),
	};
	const ctx = { ui: { input: vi.fn(async () => inputValue), notify: vi.fn() } };
	sessionNaming(pi as any);
	return { pi, ctx, rename: (args: string) => commands.get("rename")!.handler(args, ctx) };
}

describe("session naming", () => {
	it("listens to no events, so it never names a session by itself", () => {
		expect(harness().pi.on).not.toHaveBeenCalled();
	});

	it("renames from the command argument, replacing an existing name", async () => {
		const h = harness("Old");
		await h.rename("  Auth refactor  ");
		expect(h.pi.setSessionName).toHaveBeenCalledExactlyOnceWith("Auth refactor");
		expect(h.ctx.ui.input).not.toHaveBeenCalled();
		expect(h.ctx.ui.notify).toHaveBeenCalledWith("Session renamed: Auth refactor", "info");
	});

	it("asks for a name when none is given", async () => {
		const h = harness("Old", "New");
		await h.rename("");
		expect(h.ctx.ui.input).toHaveBeenCalledWith("Rename session", "Old");
		expect(h.pi.setSessionName).toHaveBeenCalledExactlyOnceWith("New");
	});

	it.each([undefined, "   "])("keeps the name when the prompt returns %j", async (value) => {
		const h = harness("Old", value);
		await h.rename("");
		expect(h.pi.setSessionName).not.toHaveBeenCalled();
	});
});
