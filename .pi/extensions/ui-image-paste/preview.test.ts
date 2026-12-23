import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Editor,
	getCapabilities,
	ScrollView,
	setCapabilities,
	type Terminal,
	type TerminalCapabilities,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	visibleWidth,
	VStack,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PastedImageRegistry } from "./pasted-images.ts";
import { MAX_THUMBNAIL, PastedImagePreview } from "./preview.ts";

const TMP = "/tmp/pi-test";
const COLUMNS = 80;
const ROWS = 30;
const LEFT = "\x1b[D";
const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
const clip = (index: number) => `${TMP}/pi-clipboard-0f8fad5b-d9cb-469f-a165-7086772895${String(index).padStart(2, "0")}.png`;

/** A PNG header is enough for dimensions; the fake terminal never decodes it. */
function png(width: number, height: number): Buffer {
	const buffer = Buffer.alloc(33);
	Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(buffer);
	buffer.writeUInt32BE(width, 16);
	buffer.writeUInt32BE(height, 20);
	return buffer;
}

class FakeTerminal implements Terminal {
	columns = COLUMNS;
	rows = ROWS;
	kittyProtocolActive = false;
	start(): void {}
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
	setProgramStatus(): void {}
}

/** Pi's interactive layout in a real renderer: transcript, widget, three-row editor, two-row footer. */
function createHarness(options: { mode?: "fullscreen" | "regular"; image?: Buffer; showImages?: boolean } = {}) {
	const terminal = new FakeTerminal();
	const fullscreen = options.mode !== "regular";
	const tui = fullscreen ? new TuiAltScreen(terminal) : new TuiMainScreen(terminal);
	const registry = new PastedImageRegistry(() => options.image ?? png(900, 900), TMP);
	registry.placeholderFor(clip(0));
	registry.placeholderFor(clip(1));

	const transcript = new Container();
	for (let row = 0; row < 40; row++) transcript.addChild(new Text(`reply ${row}`, 0, 0));
	const preview = new PastedImagePreview({ tui, registry, theme, showImages: () => options.showImages ?? true });
	const widgets = new Container();
	widgets.addChild(preview);
	const editor = new Editor(tui, { borderColor: (text) => text, selectList: {} as never });
	const editorSlot = new Container();
	editorSlot.addChild(editor);
	const footer = new Text("footer one\nfooter two", 0, 0);

	for (const child of [transcript, widgets, editorSlot, footer]) tui.addChild(child);
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(new VStack([
			{ component: new ScrollView(transcript, { follow: "end", primary: true }), basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: new VStack([widgets, editorSlot, footer].map((component) => ({ component }))), basis: "auto", grow: 0 },
		]));
	}
	tui.setFocus(editor);
	tui.start();

	/** Render, let the preview react, and return the visible rows. */
	const screen = async (): Promise<string[]> => {
		tui.requestRender();
		tui.renderNow();
		await Promise.resolve();
		tui.renderNow();
		const { previousScreen, previousLines } = tui as unknown as { previousScreen?: string[]; previousLines?: string[] };
		return (previousScreen ?? previousLines ?? []).slice(-ROWS).map((line) =>
			line.replace(/\x1b_G[^\x1b]*\x1b\\/g, "<IMG>").replace(/\x1b\[[\d;]*m|\x1b\]8;;\x07/g, "").trimEnd());
	};
	const type = (text: string) => editor.insertTextAtCursor(text);
	const left = (count: number) => {
		for (let step = 0; step < count; step++) editor.handleInput(LEFT);
	};
	return { tui, terminal, preview, editor, screen, type, left };
}

let saved: TerminalCapabilities;
let active: ReturnType<typeof createHarness> | undefined;
beforeEach(() => {
	saved = getCapabilities();
	setCapabilities({ ...saved, images: "kitty" });
});
afterEach(() => {
	active?.preview.dispose();
	active?.tui.stop();
	active = undefined;
	setCapabilities(saved);
});

describe("PastedImagePreview", () => {
	it.each(["fullscreen", "regular"] as const)("sits at the bottom right above the input box in %s mode", async (mode) => {
		active = createHarness({ mode });
		active.type("see [image #1]");
		const rows = await active.screen();

		const bottom = rows.findIndex((row) => row.includes("╰"));
		const top = rows.findIndex((row) => row.includes("╭ [image #1] png · 900×900 ─"));
		// Editor (3 rows) and footer (2 rows) stay uncovered.
		expect(bottom).toBe(ROWS - 6);
		expect(bottom - top - 1).toBe(MAX_THUMBNAIL.rows);
		expect(rows[top + 1]).toContain("<IMG>");
		for (const row of [top, bottom]) expect(visibleWidth(rows[row]!)).toBe(COLUMNS - 1);
		// The transcript beside it stays visible.
		expect(rows[bottom]).toMatch(/^reply \d+ +╰/);
	});

	it("shows only while the cursor is on or directly next to the placeholder", async () => {
		active = createHarness();
		const { screen, type, left, tui } = active;
		const visible = async () => {
			await screen();
			return tui.hasOverlay();
		};
		type("a [image #1]");
		expect(await visible()).toBe(true); // directly after
		left(5);
		expect(await visible()).toBe(true); // inside
		left(5);
		expect(await visible()).toBe(true); // directly before
		left(1);
		expect(await visible()).toBe(false);
		type("b");
		expect(await visible()).toBe(false);
	});

	it("switches image with the cursor and hides when the placeholder is gone", async () => {
		active = createHarness();
		const { screen, type, left, editor, tui } = active;
		type("[image #1] and [image #2]");
		expect((await screen()).join("\n")).toContain("╭ [image #2]");
		left(20);
		const rows = (await screen()).join("\n");
		expect(rows).toContain("╭ [image #1]");
		expect(rows).not.toContain("╭ [image #2]");
		editor.setText("");
		await screen();
		expect(tui.hasOverlay()).toBe(false);
	});

	it("moves up when the input box grows", async () => {
		active = createHarness();
		active.type("one\ntwo\n[image #1]");
		expect((await active.screen()).findIndex((row) => row.includes("╰"))).toBe(ROWS - 8);
	});

	it("hides while something else has focus and after disposal", async () => {
		active = createHarness();
		const { screen, type, tui, editor, preview } = active;
		type("[image #1]");
		await screen();
		tui.setFocus(new Text("dialog", 0, 0));
		await screen();
		expect(tui.hasOverlay()).toBe(false);
		tui.setFocus(editor);
		await screen();
		expect(tui.hasOverlay()).toBe(true);
		preview.dispose();
		await screen();
		expect(tui.hasOverlay()).toBe(false);
	});

	it("shrinks to fit a small terminal and does not enlarge small images", async () => {
		active = createHarness();
		active.terminal.rows = 12;
		active.type("[image #1]");
		const rows = (await active.screen()).slice(-12);
		expect(rows.findIndex((row) => row.includes("╭"))).toBe(0);
		expect(rows.findIndex((row) => row.includes("╰"))).toBe(6);
		active.preview.dispose();
		active.tui.stop();

		active = createHarness({ image: png(9, 18) });
		active.type("[image #1]");
		const small = await active.screen();
		expect(small.findIndex((row) => row.includes("╰")) - small.findIndex((row) => row.includes("╭"))).toBe(2);
	});

	it.each([
		["showImages is off", "kitty", false],
		["the terminal has no images", null, true],
		["the terminal uses the iTerm2 protocol", "iterm2", true],
	] as const)("shows only the label when %s", async (_name, images, showImages) => {
		setCapabilities({ ...saved, images });
		active = createHarness({ showImages });
		active.type("[image #1]");
		const rows = await active.screen();
		expect(rows[ROWS - 6]).toMatch(/ \[image #1\] png · 900×900$/);
		expect(rows.join("\n")).not.toMatch(/<IMG>|╭/);
	});
});
