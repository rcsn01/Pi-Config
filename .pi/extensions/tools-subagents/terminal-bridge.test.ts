import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sockets = vi.hoisted(() => [] as any[]);
vi.mock("node:net", async () => {
	const { EventEmitter } = await import("node:events");
	return { Socket: class extends EventEmitter { writable = true; sent: any[] = []; constructor() { super(); sockets.push(this); } write(line: string) { this.sent.push(JSON.parse(line)); return true; } } };
});
const { default: bridge } = await import("./terminal-bridge.ts");
const { renderFooterPanel, clickFooterPanel } = await import("../_shared/footer-panel.ts");
const { theme } = await import("./test-harness.ts");
const KEY = Symbol.for("pi-config.subagent-bridge.v1");
const row = (runId: string) => ({ runId, agent: "default", label: `Wait ${runId}`, model: "m", status: "running", chatting: false, tokens: 0 });

function load() {
	const handlers: Record<string, any> = {}; const commands: Record<string, any> = {};
	let input!: (data: string) => any; let text = ""; let idle = true;
	const editor = { getText: () => text, addToHistory() {} };
	const tui = { requestRender: vi.fn(), start: vi.fn(), stop: vi.fn(), terminal: { rows: 40 }, getFocusedComponent: () => editor };
	const pi = { on: (name: string, handler: any) => { handlers[name] = handler; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, sendUserMessage: vi.fn() };
	const ctx = { isIdle: () => idle, abort: vi.fn(), ui: { notify: vi.fn(), setWidget: (_k: string, factory: any) => factory?.(tui, theme()), onTerminalInput: (handler: any) => { input = handler; return vi.fn(); } } };
	bridge(pi as any); handlers.session_start({}, ctx);
	const socket = sockets.at(-1);
	return {
		handlers, commands, pi, ctx, tui, socket, input: (data: string) => input(data),
		receive: (message: object) => socket.emit("data", Buffer.from(`${JSON.stringify(message)}\n`)),
		type: (value: string) => { text = value; }, busy: () => { idle = false; }, take: () => socket.sent.splice(0),
	};
}

beforeEach(() => { delete (globalThis as any)[KEY]; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("terminal bridge", () => {
	it("announces itself once, and keeps its connection when the session is replaced", () => {
		const h = load(); expect(h.take()).toEqual([{ type: "terminal_ready" }]);
		const count = sockets.length; h.handlers.session_shutdown(); const next = load();
		expect(sockets).toHaveLength(count); expect(next.take()).toEqual([]);
	});

	it("delivers prompts and reports whether the agent started", () => {
		const h = load(); h.take();
		h.receive({ type: "prompt", id: "1", message: "go" });
		expect(h.pi.sendUserMessage).toHaveBeenCalledWith("go", { deliverAs: "steer" });
		h.handlers.agent_start();
		expect(h.take()).toEqual([{ type: "agent_start" }, { type: "response", id: "1", success: true, data: { disposition: "started" } }]);
		h.receive({ type: "prompt", id: "2", message: "no model" }); vi.advanceTimersByTime(2000);
		expect(h.take()).toMatchObject([{ type: "response", id: "2", success: false }]);
		h.busy(); h.receive({ type: "prompt", id: "3", message: "steer" });
		expect(h.take()).toMatchObject([{ id: "3", data: { disposition: "queued" } }]);
	});

	it("shows the shared menu and switches by click and shift+tab", () => {
		const h = load(); h.take();
		h.receive({ type: "menu", rows: [row("a"), row("b")], current: "a", mainWaiting: true });
		const lines = renderFooterPanel(90, theme());
		expect(lines[1]).toContain("main · needs your answer"); expect(lines[2]).toContain("● default  Wait a");
		clickFooterPanel(3); clickFooterPanel(1); h.input("\x1b[Z");
		expect(h.take()).toEqual([{ type: "open", runId: "b" }, { type: "open" }, { type: "open", runId: "b" }]);
	});

	it("goes back to main instead of quitting or suspending", () => {
		const h = load(); h.take();
		expect(h.input("\x1a")).toEqual({ consume: true });
		expect(h.input("\x04")).toEqual({ consume: true }); expect(h.take()).toEqual([{ type: "open" }]);
		expect(h.input("\x03")).toBeUndefined(); expect(h.input("\x03")).toEqual({ consume: true }); expect(h.take()).toEqual([{ type: "open" }]);
		h.type("draft"); expect(h.input("\x04")).toBeUndefined(); expect(h.take()).toEqual([]);
	});

	it("restarts the screen when shown and marks its last output when hidden", () => {
		const h = load(); const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			h.receive({ type: "hide" }); expect(h.tui.stop).toHaveBeenCalledOnce(); expect(write).toHaveBeenCalledWith(expect.stringContaining("pi-agent-hidden"));
			h.receive({ type: "show" }); expect(h.tui.stop).toHaveBeenCalledOnce(); expect(h.tui.start).toHaveBeenCalledOnce();
		} finally { write.mockRestore(); }
	});

	it("refuses typed messages when told to, and counts the others", () => {
		const h = load(); h.take();
		expect(h.handlers.input({ source: "interactive" })).toBeUndefined(); expect(h.take()).toEqual([{ type: "user_input" }]);
		h.receive({ type: "menu", rows: [], current: "a", mainWaiting: false, refusal: "Plan Mode" });
		expect(h.handlers.input({ source: "interactive" })).toEqual({ action: "handled" }); expect(h.ctx.ui.notify).toHaveBeenCalledWith("Plan Mode", "error");
		expect(h.handlers.input({ source: "extension" })).toBeUndefined(); expect(h.take()).toEqual([]);
	});
});
