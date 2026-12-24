import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { AgentChat } from "./agent-chat.ts";
import { AgentList } from "./agent-list.ts";
import { installAgentUi } from "./agent-ui.ts";
import type { SubagentRunRow, SubagentRunView } from "./subagent-runs.ts";
import { theme as plainTheme } from "./test-harness.ts";

beforeAll(() => initTheme("dark"));
const theme = plainTheme();
const UP = "\x1b[A", DOWN = "\x1b[B", ENTER = "\r", ESC = "\x1b";
const row = (runId: string, overrides: Partial<SubagentRunRow> = {}): SubagentRunRow =>
	({ runId, agent: "explorer", label: `Wait ${runId}`, model: "m", status: "running", chatting: false, startedAt: 0, tokens: 36_100, ...overrides });

function list(rows: SubagentRunRow[]) {
	const actions = { rows: () => rows, open: vi.fn(), main: vi.fn(), stop: vi.fn() };
	return { list: new AgentList(actions, () => 65_000), actions };
}

describe("agent list", () => {
	it("shows main and one full-width line per agent", () => {
		const { list: l } = list([row("a"), row("b", { status: "queued" }), row("c", { status: "completed", finishedAt: 6000 })]);
		const lines = l.render(80, theme);
		expect(lines).toHaveLength(5);
		expect(lines[1]).toMatch(/^ {2}● main +↓ or click to manage$/);
		expect(lines[2]).toMatch(/^ {2}○ explorer {2}Wait a +1m 5s · ↓ 36\.1k tokens$/);
		expect(lines[3]).toMatch(/queued$/);
		expect(lines[4]).toMatch(/^ {2}✓ explorer {2}Wait c +6s/);
		for (const width of [5, 20, 80]) for (const line of l.render(width, theme)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	});

	it("selects, opens, stops and removes with the keyboard, and passes typing through", () => {
		const { list: l, actions } = list([row("a"), row("b", { status: "completed" })]);
		l.focus();
		expect(l.render(80, theme)[2]).toMatch(/^→ /);
		l.handleKey("x"); expect(actions.stop).toHaveBeenCalledWith("a");
		l.handleKey(DOWN); l.handleKey(DOWN);
		l.handleKey(ENTER); expect(actions.open).toHaveBeenCalledWith("b"); expect(l.focused).toBe(false);
		l.focus(); l.handleKey(DOWN); l.handleKey("x");
		expect(l.render(80, theme).join("\n")).not.toContain("Wait b");
		expect(l.handleKey(UP)).toBe(true); expect(l.focused).toBe(true);
		expect(l.handleKey(UP)).toBe(true); expect(l.focused).toBe(false);
		l.focus(); expect(l.handleKey("h")).toBe(false); expect(l.focused).toBe(false);
	});

	it("opens the clicked agent, and expands the folded line", () => {
		const { list: l, actions } = list([row("a"), row("b", { status: "completed" })]);
		l.render(80, theme);
		expect(l.click(0)).toBe(false); expect(l.click(9)).toBe(false);
		expect(l.click(3)).toBe(true); expect(actions.open).toHaveBeenCalledWith("b");
		l.foldFinished(); l.render(80, theme);
		expect(l.click(3)).toBe(true); expect(l.focused).toBe(true);
		expect(l.render(80, theme)[3]).toContain("Wait b");
		l.click(1); expect(l.focused).toBe(false); expect(actions.main).toHaveBeenCalledOnce();
	});

	it("folds finished agents once the user moves on, and scrolls long lists", () => {
		const rows = Array.from({ length: 12 }, (_, i) => row(`r${i}`, { status: "completed" }));
		const { list: l } = list(rows);
		expect(l.render(80, theme).at(-1)).toContain("↓ 4 more");
		l.foldFinished();
		expect(l.render(80, theme)).toEqual(["", "  ○ 12 finished agents · ↓ to view"]);
		l.focus(); for (let i = 0; i < 11; i++) l.handleKey(DOWN);
		expect(l.render(80, theme).join("\n")).toContain("→ ✓ explorer  Wait r11");
	});
});

describe("agent chat", () => {
	function chat(view: Partial<SubagentRunView> = {}) {
		const menu = list([row("a"), row("b")]);
		const options = {
			tui: { terminal: { rows: 20, columns: 60 }, requestRender: vi.fn() } as any, theme,
			editorTheme: { borderColor: (t: string) => t, selectList: {} as any }, runId: "a", list: menu.list, drafts: new Map<string, string>(),
			view: (runId: string) => ({ row: row(runId), entries: [], queued: [], hasUnreportedReply: false, ...view }) as SubagentRunView,
			send: vi.fn(), stop: vi.fn(), report: vi.fn(), close: vi.fn(),
		};
		const component = new AgentChat(options);
		menu.actions.open.mockImplementation((runId: string) => component.show(runId));
		menu.actions.main.mockImplementation(() => component.close());
		return { component, options, text: () => component.render(60).map((line) => stripTerminalSequences(line)) };
	}

	it("fills the screen with the transcript, queued messages and hints", () => {
		const h = chat({
			entries: [{ kind: "user", text: "look" }, { kind: "tool", id: "1", tool: "read", args: "a.ts", state: "success", output: "1\n2\n3\n4\n5" }, { kind: "assistant", text: "Found **it**" }],
			queued: ["also this"],
		});
		const lines = h.text();
		expect(lines).toHaveLength(20);
		for (const line of h.component.render(60)) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		const all = lines.join("\n");
		expect(all).toContain("explorer  Wait a"); expect(all).toContain("Found it"); expect(all).toContain("also this (queued)");
		expect(all).toContain("enter steer");
	});

	it("sends typed text, and gives it back with the reason when refused", () => {
		const h = chat();
		for (const key of "hi") h.component.handleInput(key);
		h.component.handleInput(ENTER);
		expect(h.options.send).toHaveBeenCalledWith("a", "hi");
		h.options.send.mockImplementation(() => { throw new Error("Plan Mode only"); });
		for (const key of "no") h.component.handleInput(key);
		h.component.handleInput(ENTER);
		expect(h.text().join("\n")).toContain("Plan Mode only");
		h.component.handleInput(ESC);
		expect(h.options.close).toHaveBeenCalledOnce(); expect(h.options.drafts.get("a")).toBe("no");
	});

	it("keeps the list as a menu: tab, keyboard and clicks switch agents, with a draft for each", () => {
		const h = chat();
		const current = () => h.text().find((line) => line.startsWith("  ● "));
		expect(current()).toContain("Wait a"); expect(h.text()[0]).toContain("Wait a");
		for (const key of "draft a") h.component.handleInput(key);
		h.component.handleInput("\t");
		expect(current()).toContain("Wait b"); expect(h.text().join("\n")).not.toContain("draft a");
		h.component.handleInput(DOWN); h.component.handleInput(UP); h.component.handleInput(ENTER);
		expect(current()).toContain("Wait a"); expect(h.text().join("\n")).toContain("draft a");
		const click = (label: string) => {
			const lines = h.text();
			h.component.handleMouse({ type: "click", button: "left", y: lines.map((line) => line.includes(label)).lastIndexOf(true) } as any);
		};
		click("Wait b"); expect(h.text()[0]).toContain("Wait b");
		h.component.handleInput("x"); h.component.handleInput(ENTER);
		expect(h.options.send).toHaveBeenCalledWith("b", "x");
		click("○ main"); expect(h.options.close).toHaveBeenCalledOnce();
	});

	it("holds its place while scrolled back as new output arrives", () => {
		const entries: any[] = Array.from({ length: 20 }, (_, i) => ({ kind: "notice", text: `line ${i}`, tone: "dim" }));
		const h = chat({ entries });
		expect(h.text().join("\n")).toContain("line 19");
		h.component.handleInput("\x1b[5~");
		const before = h.text().slice(2, 8);
		entries.push({ kind: "notice", text: "line 20", tone: "dim" });
		expect(h.text().slice(2, 8)).toEqual(before);
	});
});

describe("agent UI wiring", () => {
	it("takes ↓ only from an empty prompt editor, and leaves dialogs alone", async () => {
		let input!: (data: string) => any;
		let focused: any;
		const editor = { getText: () => text, addToHistory() {} };
		let text = "";
		const tui = { requestRender: vi.fn(), getFocusedComponent: () => focused };
		const ctx = { ui: {
			setWidget: (_key: string, factory: any) => factory?.(tui, theme),
			onTerminalInput: (handler: any) => { input = handler; return vi.fn(); },
			notify: vi.fn(), custom: vi.fn(async () => undefined),
		} } as any;
		const control = { rows: () => [row("a")], view: vi.fn(), send: vi.fn(), stop: vi.fn(), report: vi.fn(), subscribe: () => vi.fn(), openable: () => false, openTerminal: vi.fn(), terminals: () => [], onRequest: () => vi.fn(), refusal: () => undefined };
		const ui = installAgentUi(ctx, control);
		try {
			focused = {}; expect(input(DOWN)).toBeUndefined();
			focused = editor; text = "draft"; expect(input(DOWN)).toBeUndefined();
			text = ""; expect(input(DOWN)).toEqual({ consume: true });
			focused = {}; expect(input(ENTER)).toBeUndefined();
			focused = editor; input(DOWN); expect(input(ENTER)).toEqual({ consume: true });
			expect(ctx.ui.custom).toHaveBeenCalledOnce();
		} finally { await ui.dispose(); }
	});
});
