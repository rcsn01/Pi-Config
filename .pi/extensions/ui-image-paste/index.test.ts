import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	KeybindingsManager as TuiKeybindingsManager,
	TUI_KEYBINDINGS,
	type EditorTheme,
	type TUI,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEditorInsertTransformer, ModelCommandRoutingEditor } from "../_shared/editor-slot.ts";
import imagePasteExtension from "./index.ts";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function createPi() {
	const handlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
	const pi = { on: (name: string, handler: any) => handlers.set(name, handler) };
	imagePasteExtension(pi as any);
	return handlers;
}

function createEditor() {
	const tui = { requestRender: vi.fn(), terminal: { rows: 24, columns: 80 } } as unknown as TUI;
	const theme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
	return new ModelCommandRoutingEditor(tui, theme, new TuiKeybindingsManager(TUI_KEYBINDINGS) as any);
}

/** Write a file the way Pi's Ctrl+V handler does and return its path. */
function pasteFile(): string {
	const path = join(tmpdir(), `pi-clipboard-${randomUUID()}.png`);
	writeFileSync(path, Buffer.from(PNG_1X1, "base64"));
	files.push(path);
	return path;
}

const files: string[] = [];
let handlers: ReturnType<typeof createPi>;
let editor: ModelCommandRoutingEditor;
let setWidget: ReturnType<typeof vi.fn>;

async function startSession(mode = "tui") {
	editor = createEditor();
	setWidget = vi.fn();
	const ctx = { mode, ui: { setWidget, getEditorText: () => editor.getText(), setEditorComponent: vi.fn() } };
	await handlers.get("session_start")!({ reason: "startup" }, ctx);
}

const submit = (text: string, input?: string[]) =>
	handlers.get("input")!({ text, source: "interactive" }, { model: input ? { input } : undefined });

beforeEach(() => {
	handlers = createPi();
});

afterEach(async () => {
	await handlers.get("session_shutdown")?.({}, {});
	for (const file of files.splice(0)) rmSync(file, { force: true });
});

describe("image paste extension", () => {
	it("replaces a pasted image path with a placeholder at the cursor", async () => {
		await startSession();
		editor.insertTextAtCursor("compare ");
		editor.insertTextAtCursor(pasteFile());
		editor.insertTextAtCursor(" with ");
		editor.insertTextAtCursor(pasteFile());
		expect(editor.getText()).toBe("compare [image #1] with [image #2]");
	});

	it("leaves other inserted text and bash-mode drafts alone", async () => {
		await startSession();
		editor.insertTextAtCursor("/Users/me/notes.txt");
		expect(editor.getText()).toBe("/Users/me/notes.txt");

		editor.setText("!open ");
		const path = pasteFile();
		editor.insertTextAtCursor(path);
		expect(editor.getText()).toBe(`!open ${path}`);
	});

	it("shows a preview widget above the editor that tracks the draft", async () => {
		await startSession();
		expect(setWidget).toHaveBeenCalledWith("ui-image-paste", expect.any(Function));
		const preview = setWidget.mock.calls[0]![1]({}, { fg: (_c: string, text: string) => text });
		expect(preview.render(60)).toEqual([]);
		editor.insertTextAtCursor(pasteFile());
		expect(preview.render(60)[0]).toBe(" [image #1] png · 1×1");
	});

	it("attaches pasted images on submit for image-capable models", async () => {
		await startSession();
		editor.insertTextAtCursor(pasteFile());
		expect(await submit("what is [image #1]?", ["text", "image"])).toEqual({
			action: "transform",
			text: "what is [image #1]?",
			images: [{ type: "image", data: PNG_1X1, mimeType: "image/png" }],
		});
	});

	it("sends the file path instead for text-only models", async () => {
		await startSession();
		const path = pasteFile();
		editor.insertTextAtCursor(path);
		expect(await submit("what is [image #1]?", ["text"])).toEqual({
			action: "transform",
			text: `what is ${path}?`,
			images: [],
		});
	});

	it("passes messages without placeholders through", async () => {
		await startSession();
		expect(await submit("hello", ["text", "image"])).toEqual({ action: "continue" });
	});

	it("installs nothing outside the TUI and drops the hook at shutdown", async () => {
		await startSession("rpc");
		expect(setWidget).not.toHaveBeenCalled();
		expect(getEditorInsertTransformer()).toBeUndefined();

		await startSession();
		expect(getEditorInsertTransformer()).toBeDefined();
		await handlers.get("session_shutdown")!({}, {});
		expect(getEditorInsertTransformer()).toBeUndefined();
	});
});
