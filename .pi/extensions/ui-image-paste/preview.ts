import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type EditorComponent,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	Image,
	type OverlayHandle,
	truncateToWidth,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { PastedImage, PastedImageRegistry } from "./pasted-images.ts";

/** Largest thumbnail; smaller images keep their natural size. */
export const MAX_THUMBNAIL = { columns: 48, rows: 14 } as const;
/** Columns kept free at the right edge, so the transcript scrollbar stays usable. */
const RIGHT_MARGIN = 1;

export interface PreviewOptions {
	readonly tui: TUI;
	readonly registry: PastedImageRegistry;
	readonly theme: Theme;
	/** Whether thumbnails may be drawn (Pi's `terminal.showImages` setting). */
	readonly showImages: () => boolean;
}

/** `getCursor` and `getLines` are public on pi-tui's Editor but absent from EditorComponent. */
type CursorEditor = EditorComponent & {
	getCursor(): { line: number; col: number };
	getLines(): string[];
};

/** Pi's renderers have `getFocusedComponent`, but the TUI interface omits it. Without it the preview stays hidden. */
function focusedComponent(tui: TUI): Component | null {
	return (tui as { getFocusedComponent?: () => Component | null }).getFocusedComponent?.() ?? null;
}

function isCursorEditor(component: Component | null): component is CursorEditor {
	const candidate = component as Partial<CursorEditor> | null;
	return typeof candidate?.getCursor === "function" && typeof candidate.getLines === "function";
}

function describe(image: PastedImage): string {
	const kind = image.mimeType.replace(/^image\//, "");
	const size = getImageDimensions(image.data, image.mimeType);
	return size ? `${kind} · ${size.widthPx}×${size.heightPx}` : kind;
}

/**
 * Shows the image whose placeholder is at the text cursor in a framed overlay
 * at the bottom right, directly above the input box.
 *
 * Mounted as a widget that draws nothing: Pi renders widgets whenever the
 * editor changes, which is the signal to check the cursor. The overlay exists
 * only while there is something to show, because Pi refuses to switch between
 * fullscreen and regular mode while any overlay exists.
 */
export class PastedImagePreview implements Component {
	private readonly imageIds = new Map<number, number>();
	private handle: OverlayHandle | undefined;
	/** Everything the shown overlay was laid out from; undefined forces a rebuild. */
	private shownLayout: string | undefined;
	private syncQueued = false;
	private disposed = false;

	constructor(private readonly options: PreviewOptions) {}

	render(): string[] {
		// Changing the overlay stack in the middle of a frame is unsafe, so wait for the frame to finish.
		if (!this.syncQueued) {
			this.syncQueued = true;
			queueMicrotask(() => {
				this.syncQueued = false;
				this.sync();
			});
		}
		return [];
	}

	/** Theme or cell size changed. */
	invalidate(): void {
		this.shownLayout = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.hide();
	}

	private sync(): void {
		if (this.disposed) return;
		const { tui, registry } = this.options;
		const editor = focusedComponent(tui);
		if (!isCursorEditor(editor)) return this.hide();
		const { line, col } = editor.getCursor();
		const image = registry.atCursor(editor.getLines()[line] ?? "", col);
		if (!image) return this.hide();

		const { columns, rows } = tui.terminal;
		const bottom = this.rowsFromEditorDown(editor, columns);
		const drawThumbnail = this.options.showImages();
		const layout = [image.number, columns, rows, bottom, drawThumbnail].join();
		if (layout === this.shownLayout) return;

		this.hide();
		const lines = this.frame(image, columns - RIGHT_MARGIN, rows - bottom, drawThumbnail);
		this.shownLayout = layout;
		this.handle = tui.showOverlay({ render: () => lines, invalidate: () => {} }, {
			anchor: "bottom-right",
			width: Math.max(...lines.map(visibleWidth)),
			margin: { bottom, right: RIGHT_MARGIN },
			nonCapturing: true,
		});
	}

	private hide(): void {
		this.handle?.hide();
		this.handle = undefined;
		this.shownLayout = undefined;
	}

	/** Height of the input box and everything below it. */
	private rowsFromEditorDown(editor: Component, width: number): number {
		const { children } = this.options.tui;
		const index = children.findIndex((child) =>
			child === editor || (child as { children?: Component[] }).children?.includes(editor));
		if (index === -1) return 0;
		return children.slice(index).reduce((sum, child) => sum + child.render(width).length, 0);
	}

	private frame(image: PastedImage, maxWidth: number, maxHeight: number, drawThumbnail: boolean): string[] {
		const { theme } = this.options;
		const label = ` ${theme.fg("accent", image.token)} ${theme.fg("muted", describe(image))} `;
		const thumbnail = drawThumbnail ? this.thumbnail(image, maxWidth - 2, maxHeight - 2) : undefined;
		if (!thumbnail) return [truncateToWidth(label, maxWidth, "…")];

		const border = (text: string) => theme.fg("border", text);
		const innerWidth = Math.min(maxWidth - 2, Math.max(thumbnail.columns, visibleWidth(label)));
		const title = truncateToWidth(label, innerWidth, "…");
		const left = Math.floor((innerWidth - thumbnail.columns) / 2);
		const right = innerWidth - left;
		return [
			border("╭") + title + border(`${"─".repeat(innerWidth - visibleWidth(title))}╮`),
			// The image sequence takes no columns and leaves the cursor in place.
			...thumbnail.lines.map((line) => border("│") + " ".repeat(left) + line + " ".repeat(right) + border("│")),
			border(`╰${"─".repeat(innerWidth)}╯`),
		];
	}

	/**
	 * Undefined where no image can be drawn in an overlay. That includes the
	 * iTerm2 protocol: its images move the cursor, which breaks the text that
	 * the overlay compositor writes after them.
	 */
	private thumbnail(image: PastedImage, maxColumns: number, maxRows: number) {
		if (getCapabilities().images !== "kitty" || maxColumns < 1 || maxRows < 1) return undefined;
		const size = getImageDimensions(image.data, image.mimeType);
		const naturalColumns = size ? Math.ceil(size.widthPx / getCellDimensions().widthPx) : MAX_THUMBNAIL.columns;
		const maxWidthCells = Math.min(maxColumns, MAX_THUMBNAIL.columns, naturalColumns);
		const component = new Image(image.data, image.mimeType, { fallbackColor: (text) => text }, {
			maxWidthCells,
			maxHeightCells: Math.min(maxRows, MAX_THUMBNAIL.rows),
			// Reusing the id lets the terminal keep the uploaded image.
			imageId: this.imageIds.get(image.number),
		});
		// Image reserves two columns of its width.
		const lines = component.render(maxWidthCells + 2);
		const columns = /^\x1b_G[^;]*\bc=(\d+)/.exec(lines[0] ?? "")?.[1];
		if (columns === undefined) return undefined;
		const imageId = component.getImageId();
		if (imageId !== undefined) this.imageIds.set(image.number, imageId);
		return { lines, columns: Number(columns) };
	}
}
