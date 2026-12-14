import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, type TerminalCapabilities } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PastedImageRegistry } from "./pasted-images.ts";
import { MAX_PREVIEWS, PastedImagePreview } from "./preview.ts";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const TMP = "/tmp/pi-test";
const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
const clip = (index: number) => `${TMP}/pi-clipboard-0f8fad5b-d9cb-469f-a165-7086772895${String(index).padStart(2, "0")}.png`;

let saved: TerminalCapabilities;
beforeEach(() => {
	saved = getCapabilities();
});
afterEach(() => setCapabilities(saved));

function preview(count: number, draft: (tokens: string[]) => string, showImages = true) {
	const registry = new PastedImageRegistry(() => Buffer.from(PNG_1X1, "base64"), TMP);
	const tokens = Array.from({ length: count }, (_, index) => registry.placeholderFor(clip(index)));
	return new PastedImagePreview({ registry, theme, getDraft: () => draft(tokens), showImages: () => showImages });
}

describe("PastedImagePreview", () => {
	it("renders nothing without placeholders in the draft", () => {
		expect(preview(1, () => "no images here").render(60)).toEqual([]);
	});

	it("labels each image and follows the draft as placeholders are removed", () => {
		setCapabilities({ ...saved, images: null });
		let draft = "[image #1] and [image #2]";
		const registry = new PastedImageRegistry(() => Buffer.from(PNG_1X1, "base64"), TMP);
		registry.placeholderFor(clip(0));
		registry.placeholderFor(clip(1));
		const component = new PastedImagePreview({ registry, theme, getDraft: () => draft, showImages: () => true });

		expect(component.render(60)).toEqual([" [image #1] png · 1×1", " [image #2] png · 1×1"]);
		draft = "only [image #2]";
		expect(component.render(60)).toEqual([" [image #2] png · 1×1"]);
	});

	it("draws a thumbnail under each label on image-capable terminals", () => {
		setCapabilities({ ...saved, images: "kitty" });
		const lines = preview(1, (tokens) => tokens.join(" ")).render(60);
		expect(lines[0]).toBe(" [image #1] png · 1×1");
		// Kitty graphics: an APC image sequence after the one-column indent.
		expect(lines[1]!.startsWith(" \x1b_G")).toBe(true);
	});

	it("omits thumbnails when Pi's showImages setting is off", () => {
		setCapabilities({ ...saved, images: "kitty" });
		const lines = preview(1, (tokens) => tokens.join(" "), false).render(60);
		expect(lines).toEqual([" [image #1] png · 1×1"]);
	});

	it("caps the number of previews", () => {
		setCapabilities({ ...saved, images: null });
		const lines = preview(MAX_PREVIEWS + 2, (tokens) => tokens.join(" ")).render(60);
		expect(lines).toHaveLength(MAX_PREVIEWS + 1);
		expect(lines.at(-1)).toBe(" +2 more");
	});
});
