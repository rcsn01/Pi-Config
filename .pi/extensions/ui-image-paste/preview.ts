import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, getCapabilities, getImageDimensions, Image, truncateToWidth } from "@earendil-works/pi-tui";
import type { PastedImage, PastedImageRegistry } from "./pasted-images.ts";

export const MAX_PREVIEWS = 3;
const THUMBNAIL = { maxWidthCells: 24, maxHeightCells: 5 } as const;

export interface PreviewOptions {
	readonly registry: PastedImageRegistry;
	readonly theme: Theme;
	/** Current editor text; the preview follows the placeholders it contains. */
	readonly getDraft: () => string;
	/** Whether thumbnails may be drawn (Pi's `terminal.showImages` setting). */
	readonly showImages: () => boolean;
}

function describe(image: PastedImage): string {
	const kind = image.mimeType.replace(/^image\//, "");
	const size = getImageDimensions(image.data, image.mimeType);
	return size ? `${kind} · ${size.widthPx}×${size.heightPx}` : kind;
}

/** Widget above the editor: a label and small thumbnail for each image placeholder in the draft. */
export class PastedImagePreview implements Component {
	private readonly thumbnails = new Map<number, Image>();

	constructor(private readonly options: PreviewOptions) {}

	render(width: number): string[] {
		const images = this.options.registry.referenced(this.options.getDraft());
		if (images.length === 0) return [];
		const { theme } = this.options;
		const drawThumbnails = this.options.showImages() && getCapabilities().images !== null;
		const lines: string[] = [];
		for (const image of images.slice(0, MAX_PREVIEWS)) {
			const label = ` ${theme.fg("accent", image.token)} ${theme.fg("muted", describe(image))}`;
			lines.push(truncateToWidth(label, width, "…"));
			if (!drawThumbnails) continue;
			const thumbnail = this.thumbnail(image);
			const rows = thumbnail.render(Math.max(1, width - 1));
			lines.push(...rows.map((row, index) => index === 0 ? ` ${row}` : row));
		}
		if (images.length > MAX_PREVIEWS) {
			lines.push(theme.fg("muted", ` +${images.length - MAX_PREVIEWS} more`));
		}
		return lines;
	}

	invalidate(): void {
		for (const thumbnail of this.thumbnails.values()) thumbnail.invalidate();
	}

	private thumbnail(image: PastedImage): Image {
		let thumbnail = this.thumbnails.get(image.number);
		if (!thumbnail) {
			thumbnail = new Image(image.data, image.mimeType, {
				fallbackColor: (text) => this.options.theme.fg("muted", text),
			}, THUMBNAIL);
			this.thumbnails.set(image.number, thumbnail);
		}
		return thumbnail;
	}
}
