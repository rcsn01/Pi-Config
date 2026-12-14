/**
 * Sticky prompt header: while the fullscreen transcript is scrolled up, the
 * top row shows the newest prompt you sent whose block starts above the
 * viewport. Scrolling past that prompt switches the header to the one before
 * it. Clicking the header scrolls the transcript to that prompt.
 *
 * Design notes:
 * - The header is a non-capturing overlay pinned to row 0. Overlays are
 *   re-rendered on every frame, including scroll-only frames that reuse the
 *   transcript output, so the header tracks scrolling without lag.
 * - The overlay exists only while it has something to show. Pi refuses to
 *   switch between fullscreen and regular mode while any overlay exists, so
 *   a permanent overlay would break that setting.
 * - Showing and removing the overlay is driven by a short poll. Extension
 *   input listeners run after the fullscreen viewport listener, which consumes
 *   wheel input, so they never see scrolling.
 * - The header reads the previous frame's layout, which can lag one frame
 *   behind a content change. The poll requests one more render when the
 *   transcript changed after the header last rendered.
 * - Regular mode is untouched: the terminal owns scrollback there.
 * - Keyboard path: pi's `tui.altScreen.previousPrompt` / `nextPrompt` keys.
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { locatePrompts, promptAbove, renderHeaderLine, type PromptRow } from "./prompt-rows.ts";
import { collectPromptBlocks, readTranscript, type TranscriptSnapshot } from "./transcript.ts";

const WIDGET_KEY = "ui-sticky-prompt";
export const POLL_INTERVAL_MS = 50;

interface HeaderState {
	readonly snapshot: TranscriptSnapshot;
	readonly prompt: PromptRow;
}

/** Locates prompts in the transcript, re-scanning only when the content changes. */
export class PromptTracker {
	private cachedLines: readonly string[] | undefined;
	private cachedWidth = -1;
	private cachedPrompts: PromptRow[] = [];

	constructor(private readonly tui: TUI) {}

	snapshot(): TranscriptSnapshot | undefined {
		return readTranscript(this.tui);
	}

	/** The prompt to show, or undefined when the header should be hidden. */
	state(snapshot = this.snapshot()): HeaderState | undefined {
		if (!snapshot || snapshot.scrollView.isFollowingEnd) return undefined;
		if (snapshot.lines !== this.cachedLines || snapshot.contentWidth !== this.cachedWidth) {
			this.cachedPrompts = locatePrompts(snapshot.lines, collectPromptBlocks(snapshot.content, snapshot.contentWidth));
			this.cachedLines = snapshot.lines;
			this.cachedWidth = snapshot.contentWidth;
		}
		const prompt = promptAbove(this.cachedPrompts, snapshot.scrollView.scrollTop);
		return prompt ? { snapshot, prompt } : undefined;
	}
}

export class StickyPromptHeader implements Component {
	/** Transcript lines used by the last render, to detect a stale frame. */
	renderedLines: readonly string[] | undefined;
	private target: HeaderState | undefined;

	constructor(private readonly tracker: PromptTracker, private readonly theme: Theme) {}

	render(width: number): string[] {
		const snapshot = this.tracker.snapshot();
		this.renderedLines = snapshot?.lines;
		this.target = this.tracker.state(snapshot);
		if (!this.target) return [];
		return [renderHeaderLine(this.target.prompt.text, width, {
			arrow: (text) => this.theme.fg("accent", text),
			background: (text) => this.theme.bg("selectedBg", text),
		})];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" || event.type === "move" || event.button !== "left") return undefined;
		if (event.type === "click" && this.target) {
			this.target.snapshot.scrollView.scrollTo(this.target.prompt.row);
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	invalidate(): void {}
}

/** Shows the header overlay only while there is a prompt above the viewport. */
export class StickyPromptController {
	private readonly tracker: PromptTracker;
	private readonly header: StickyPromptHeader;
	private handle: OverlayHandle | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly tui: TUI, theme: Theme) {
		this.tracker = new PromptTracker(tui);
		this.header = new StickyPromptHeader(this.tracker, theme);
	}

	start(): void {
		this.timer ??= setInterval(() => this.tick(), POLL_INTERVAL_MS);
		this.timer.unref?.();
	}

	tick(): void {
		const snapshot = this.tracker.snapshot();
		const visible = this.tracker.state(snapshot) !== undefined;
		if (visible && !this.handle) {
			this.handle = this.tui.showOverlay(this.header, {
				anchor: "top-left",
				row: 0,
				col: 0,
				width: "100%",
				nonCapturing: true,
			});
		} else if (!visible && this.handle) {
			this.hideOverlay();
		} else if (this.handle && snapshot && this.header.renderedLines !== snapshot.lines) {
			this.tui.requestRender();
		}
	}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.hideOverlay();
	}

	private hideOverlay(): void {
		this.handle?.hide();
		this.handle = undefined;
	}
}

export default function stickyPromptExtension(pi: ExtensionAPI): void {
	let controller: StickyPromptController | undefined;
	const stop = () => {
		controller?.dispose();
		controller = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		stop();
		if (ctx.mode !== "tui") return;
		// A widget factory is the only extension hook that receives the TUI. The
		// widget itself renders nothing below the editor.
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			stop();
			controller = new StickyPromptController(tui, theme);
			controller.start();
			return { render: () => [], invalidate: () => {}, dispose: stop };
		}, { placement: "belowEditor" });
	});

	pi.on("session_shutdown", async () => stop());
}
