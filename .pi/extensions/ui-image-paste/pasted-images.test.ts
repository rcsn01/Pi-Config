import { describe, expect, it } from "vitest";
import { clipboardImageMimeType, PastedImageRegistry } from "./pasted-images.ts";

const TMP = "/tmp/pi-test";
const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
const pathFor = (name: string) => `${TMP}/${name}`;
const clip = (ext = "png", id = uuid) => pathFor(`pi-clipboard-${id}.${ext}`);

function registry(files: Record<string, string> = {}) {
	return new PastedImageRegistry((path) => {
		if (!(path in files)) throw new Error("missing");
		return Buffer.from(files[path]!);
	}, TMP);
}

describe("clipboardImageMimeType", () => {
	it("recognizes Pi's clipboard temp files by directory, name, and extension", () => {
		expect(clipboardImageMimeType(clip("png"), TMP)).toBe("image/png");
		expect(clipboardImageMimeType(clip("JPG"), TMP)).toBe("image/jpeg");
		expect(clipboardImageMimeType(clip("webp"), TMP)).toBe("image/webp");
	});

	it("ignores other paths and text", () => {
		expect(clipboardImageMimeType(clip("txt"), TMP)).toBeUndefined();
		expect(clipboardImageMimeType(`/elsewhere/pi-clipboard-${uuid}.png`, TMP)).toBeUndefined();
		expect(clipboardImageMimeType(pathFor("screenshot.png"), TMP)).toBeUndefined();
		expect(clipboardImageMimeType(`see ${clip()}`, TMP)).toBeUndefined();
		expect(clipboardImageMimeType(`${clip()}\n${clip()}`, TMP)).toBeUndefined();
	});
});

describe("PastedImageRegistry", () => {
	it("numbers pasted images for the whole session and passes other text through", () => {
		const second = clip("jpeg", "1f8fad5b-d9cb-469f-a165-70867728950e");
		const images = registry({ [clip()]: "one", [second]: "two" });
		expect(images.placeholderFor("hello")).toBe("hello");
		expect(images.placeholderFor(clip())).toBe("[image #1]");
		expect(images.placeholderFor(second)).toBe("[image #2]");
		expect(images.placeholderFor(clip())).toBe("[image #3]");
	});

	it("keeps the path when the file cannot be read", () => {
		expect(registry().placeholderFor(clip())).toBe(clip());
	});

	it("finds known placeholders once each, in order of appearance", () => {
		const second = clip("png", "1f8fad5b-d9cb-469f-a165-70867728950e");
		const images = registry({ [clip()]: "one", [second]: "two" });
		images.placeholderFor(clip());
		images.placeholderFor(second);
		expect(images.referenced("[image #2] then [image #9] and [image #1] [image #2]").map((image) => image.number))
			.toEqual([2, 1]);
	});

	it("attaches referenced images and keeps placeholders when the model accepts images", () => {
		const images = registry({ [clip()]: "one" });
		images.placeholderFor(clip());
		expect(images.resolve("look at [image #1]", true)).toEqual({
			text: "look at [image #1]",
			images: [{ type: "image", data: Buffer.from("one").toString("base64"), mimeType: "image/png" }],
		});
	});

	it("restores file paths when the model does not accept images", () => {
		const images = registry({ [clip()]: "one" });
		images.placeholderFor(clip());
		expect(images.resolve("look at [image #1] and [image #4]", false)).toEqual({
			text: `look at ${clip()} and [image #4]`,
			images: [],
		});
	});

	it("leaves text without known placeholders alone", () => {
		expect(registry().resolve("type [image #1] literally", true)).toBeUndefined();
	});

	it("finds the placeholder on or next to the cursor", () => {
		const registry = new PastedImageRegistry(() => Buffer.from("x"), "/tmp/pi-test");
		for (const index of [1, 2]) {
			registry.placeholderFor(`/tmp/pi-test/pi-clipboard-0f8fad5b-d9cb-469f-a165-70867728950${index}.png`);
		}
		const at = (line: string, col: number) => registry.atCursor(line, col)?.number;
		const line = "a [image #1][image #2] [image #9]";
		expect([1, 2, 7, 11].map((col) => at(line, col))).toEqual([undefined, 1, 1, 1]);
		expect(at(line, 12)).toBe(2); // between both: the cursor block covers #2
		expect(at(line, 22)).toBe(2);
		expect(at(line, 26)).toBeUndefined(); // unknown number
	});
});
