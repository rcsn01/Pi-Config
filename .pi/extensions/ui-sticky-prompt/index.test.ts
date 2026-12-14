import { initTheme, type Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, type Terminal, Text, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import stickyPromptExtension, { StickyPromptController } from "./index.ts";

class FakeTerminal implements Terminal {
	columns = 60;
	rows = 10;
	kittyProtocolActive = false;
	input: ((data: string) => void) | undefined;
	start(onInput: (data: string) => void): void {
		this.input = onInput;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
}

const plainTheme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;

function filler(document: Container, count: number, label: string): void {
	for (let index = 0; index < count; index++) document.addChild(new Text(`${label} ${index}`, 0, 0));
}

/**
 * A real fullscreen renderer with pi's transcript layout: a primary
 * follow-end ScrollView above a one-line editor. Prompts are pi's own
 * UserMessageComponent, three rows each (padding, text, padding).
 * Rows: first prompt at 3, second prompt at 26; 49 content rows, 9 visible.
 */
function createHarness() {
	const terminal = new FakeTerminal();
	const document = new Container();
	filler(document, 3, "intro");
	document.addChild(new UserMessageComponent("first prompt"));
	filler(document, 20, "reply one");
	document.addChild(new UserMessageComponent("second prompt"));
	filler(document, 20, "reply two");
	const transcript = new ScrollView(document, { follow: "end", primary: true });
	const root = new VStack([
		{ component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: new Text("editor", 0, 0), basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
	tui.setLayoutRoot(root);
	tui.start();
	tui.renderNow();
	const controller = new StickyPromptController(tui, plainTheme);
	// The last frame written to the terminal (getScreenLines() is newer than the dev dependency).
	const topRow = () => ((tui as unknown as { previousScreen: string[] }).previousScreen[0] ?? "");
	return { terminal, tui, transcript, controller, topRow };
}

let active: ReturnType<typeof createHarness> | undefined;

beforeAll(() => initTheme("dark"));

afterEach(() => {
	active?.controller.dispose();
	active?.tui.stop();
	active = undefined;
});

describe("sticky prompt header in a real fullscreen renderer", () => {
	it("stays hidden while following the end of the transcript", () => {
		active = createHarness();
		active.controller.tick();
		active.tui.renderNow();
		expect(active.tui.hasOverlay()).toBe(false);
		expect(active.topRow()).not.toContain("↑");
	});

	it("shows the last prompt once scrolled up, then the one before it", () => {
		active = createHarness();
		const { tui, transcript, controller, topRow } = active;

		tui.scrollBy(-5);
		tui.renderNow();
		controller.tick();
		tui.renderNow();
		expect(transcript.scrollTop).toBe(35);
		expect(topRow()).toContain("↑ second prompt");

		// The overlay re-renders on scroll-only frames without another poll.
		transcript.scrollTo(20);
		tui.renderNow();
		expect(topRow()).toContain("↑ first prompt");
	});

	it("jumps to the prompt on click and hides when nothing is above", () => {
		active = createHarness();
		const { terminal, tui, transcript, controller, topRow } = active;
		transcript.scrollTo(20);
		tui.renderNow();
		controller.tick();
		tui.renderNow();
		expect(topRow()).toContain("first prompt");

		terminal.input!("\x1b[<0;5;1M");
		terminal.input!("\x1b[<0;5;1m");
		tui.renderNow();
		expect(transcript.scrollTop).toBe(3);

		controller.tick();
		tui.renderNow();
		expect(tui.hasOverlay()).toBe(false);
		expect(topRow()).not.toContain("↑");
	});

	it("lets the wheel scroll the transcript through the header", () => {
		active = createHarness();
		const { terminal, tui, transcript, controller } = active;
		transcript.scrollTo(20);
		tui.renderNow();
		controller.tick();
		tui.renderNow();

		terminal.input!("\x1b[<64;5;1M");
		tui.renderNow();
		expect(transcript.scrollTop).toBeLessThan(20);
	});

	it("removes the overlay when the view returns to the end", () => {
		active = createHarness();
		const { tui, controller } = active;
		tui.scrollBy(-5);
		tui.renderNow();
		controller.tick();
		expect(tui.hasOverlay()).toBe(true);

		tui.scrollToBottom();
		tui.renderNow();
		controller.tick();
		expect(tui.hasOverlay()).toBe(false);
	});
});

describe("extension wiring", () => {
	function createPi() {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
		const pi = { on: (name: string, handler: any) => handlers.set(name, handler) };
		stickyPromptExtension(pi as any);
		return handlers;
	}

	it("does nothing outside the TUI", async () => {
		const setWidget = vi.fn();
		await createPi().get("session_start")!({}, { mode: "rpc", ui: { setWidget } });
		expect(setWidget).not.toHaveBeenCalled();
	});

	it("installs an empty widget below the editor that owns the controller", async () => {
		const setWidget = vi.fn();
		const handlers = createPi();
		await handlers.get("session_start")!({}, { mode: "tui", ui: { setWidget } });

		expect(setWidget).toHaveBeenCalledWith("ui-sticky-prompt", expect.any(Function), { placement: "belowEditor" });
		const tui = { mode: "regular", showOverlay: vi.fn(), requestRender: vi.fn() };
		const widget = setWidget.mock.calls[0]![1](tui, plainTheme);
		expect(widget.render(80)).toEqual([]);
		widget.dispose();
		await handlers.get("session_shutdown")!({}, {});
		expect(tui.showOverlay).not.toHaveBeenCalled();
	});
});
