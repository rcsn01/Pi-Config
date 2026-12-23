import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";

/** Image content as Pi sends it to a model. */
export interface ImageAttachment {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
}

export interface PastedImage {
	readonly number: number;
	readonly token: string;
	readonly path: string;
	readonly mimeType: string;
	/** Base64 file contents, read once at paste time. */
	readonly data: string;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

/** Pi writes a pasted clipboard image to `<tmpdir>/pi-clipboard-<uuid>.<ext>` and inserts that path. */
const CLIPBOARD_FILE = /^pi-clipboard-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.([a-z]+)$/i;
const TOKEN = /\[image #(\d+)\]/g;

export function tokenFor(number: number): string {
	return `[image #${number}]`;
}

/** The image MIME type when `text` is exactly a Pi clipboard-image temp path. */
export function clipboardImageMimeType(text: string, tempDirectory = tmpdir()): string | undefined {
	if (dirname(text) !== tempDirectory) return undefined;
	const match = CLIPBOARD_FILE.exec(basename(text));
	return match ? MIME_BY_EXTENSION[match[1]!.toLowerCase()] : undefined;
}

export interface ResolvedInput {
	readonly text: string;
	readonly images: readonly ImageAttachment[];
}

/**
 * Session-scoped map from `[image #N]` placeholders to pasted image files.
 * Numbers increase for the whole session, so a placeholder recalled from
 * history never refers to a different image.
 */
export class PastedImageRegistry {
	private readonly images = new Map<number, PastedImage>();
	private nextNumber = 1;

	constructor(
		private readonly readFile: (path: string) => Buffer = readFileSync,
		private readonly tempDirectory = tmpdir(),
	) {}

	/** Replace a pasted-image temp path with a new placeholder; other text passes through. */
	placeholderFor(text: string): string {
		const mimeType = clipboardImageMimeType(text, this.tempDirectory);
		if (!mimeType) return text;
		let data: string;
		try {
			data = this.readFile(text).toString("base64");
		} catch {
			return text;
		}
		const number = this.nextNumber++;
		const image = { number, token: tokenFor(number), path: text, mimeType, data };
		this.images.set(number, image);
		return image.token;
	}

	/** Known images referenced in `text`, in order of first appearance. */
	referenced(text: string): PastedImage[] {
		const seen = new Set<number>();
		const found: PastedImage[] = [];
		for (const match of text.matchAll(TOKEN)) {
			const number = Number(match[1]);
			const image = this.images.get(number);
			if (!image || seen.has(number)) continue;
			seen.add(number);
			found.push(image);
		}
		return found;
	}

	/** Where known placeholders are in `text`. */
	placeholderRanges(text: string): { start: number; end: number }[] {
		return [...text.matchAll(TOKEN)]
			.filter((match) => this.images.has(Number(match[1])))
			.map((match) => ({ start: match.index, end: match.index + match[0].length }));
	}

	/**
	 * The known image whose placeholder in `line` contains or touches the
	 * cursor. Between two adjacent placeholders, the one under the cursor wins.
	 */
	atCursor(line: string, col: number): PastedImage | undefined {
		let endingAtCursor: PastedImage | undefined;
		for (const match of line.matchAll(TOKEN)) {
			const image = this.images.get(Number(match[1]));
			const end = match.index + match[0].length;
			if (!image || col < match.index || col > end) continue;
			if (col < end) return image;
			endingAtCursor = image;
		}
		return endingAtCursor;
	}

	/**
	 * Prepare submitted text. With image support, placeholders stay in the
	 * text and the images are attached in placeholder order. Without it, each
	 * placeholder becomes its file path again, as Pi would have sent it.
	 */
	resolve(text: string, supportsImages: boolean): ResolvedInput | undefined {
		const referenced = this.referenced(text);
		if (referenced.length === 0) return undefined;
		if (supportsImages) {
			return {
				text,
				images: referenced.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })),
			};
		}
		const paths = new Map(referenced.map((image) => [image.token, image.path]));
		return { text: text.replace(TOKEN, (token) => paths.get(token) ?? token), images: [] };
	}
}
