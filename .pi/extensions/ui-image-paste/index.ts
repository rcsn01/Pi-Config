/**
 * Pasted-image placeholders: Ctrl+V on a clipboard image inserts
 * `[image #N]` instead of Pi's temp-file path, a preview appears at the bottom
 * right while the text cursor is on or next to a placeholder, and on submit
 * the images are attached to the message.
 *
 * Design notes:
 * - Pi saves a pasted clipboard image to `<tmpdir>/pi-clipboard-<uuid>.<ext>`
 *   and inserts that path through the mounted editor's `insertTextAtCursor`.
 *   The editor-slot module passes those insertions through this extension's
 *   insert transformer, so the placeholder lands exactly at the cursor. This
 *   needs a `ModelCommandRoutingEditor` in the slot (ui-model-selector or
 *   ui-message-history); with Pi's default editor, paths stay as they are.
 * - Previously Pi sent only the path, so a model saw the image only if it
 *   read the file. Now the image is attached when the current model accepts
 *   images; otherwise each placeholder is replaced by its path as before.
 * - The editor treats a placeholder as one character, so it is deleted as a
 *   whole. Typed text such as `[image #9]` without an image stays ordinary text.
 * - Bash-mode (`!`) drafts keep raw paths.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSessionEditorLifetime } from "../_shared/editor-slot.ts";
import { PastedImageRegistry } from "./pasted-images.ts";
import { PastedImagePreview } from "./preview.ts";

const WIDGET_KEY = "ui-image-paste";

function modelSupportsImages(ctx: ExtensionContext): boolean {
	const input = (ctx.model as { input?: readonly string[] } | undefined)?.input;
	return Array.isArray(input) && input.includes("image");
}

function showImagesSetting(pi: ExtensionAPI): boolean {
	const getSettings = (pi as { getSettings?: () => { terminal?: { showImages?: boolean } } }).getSettings;
	return getSettings?.call(pi).terminal?.showImages !== false;
}

export default function imagePasteExtension(pi: ExtensionAPI): void {
	const lifetime = createSessionEditorLifetime(pi);
	let registry = new PastedImageRegistry();
	let preview: PastedImagePreview | undefined;

	pi.on("session_start", async (event, ctx) => {
		registry = new PastedImageRegistry();
		const sessionRegistry = registry;
		if (ctx.mode !== "tui") return;

		lifetime.install(event, ctx, {
			id: WIDGET_KEY,
			insertTextTransformer: (text) =>
				ctx.ui.getEditorText().trimStart().startsWith("!") ? text : sessionRegistry.placeholderFor(text),
			atomicRangeFinder: (text) => sessionRegistry.placeholderRanges(text),
		});
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			preview?.dispose();
			preview = new PastedImagePreview({
				tui,
				registry: sessionRegistry,
				theme,
				showImages: () => showImagesSetting(pi),
			});
			return preview;
		});
	});

	pi.on("session_shutdown", async () => {
		preview?.dispose();
		preview = undefined;
	});

	pi.on("input", async (event, ctx) => {
		const resolved = registry.resolve(event.text, modelSupportsImages(ctx));
		if (!resolved) return { action: "continue" };
		return {
			action: "transform",
			text: resolved.text,
			images: [...(event.images ?? []), ...resolved.images],
		};
	});
}
