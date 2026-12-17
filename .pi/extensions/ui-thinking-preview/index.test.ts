import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyThinkingPreviews, createThinkingPreviewExtension, installThinkingPreviews } from "./index.ts";

const ANSI = (text: string) => `\x1b[3m\x1b[38;5;244m${text}\x1b[39m\x1b[23m`;

function labelRow(text: string) {
	return { text, setText: vi.fn(function (this: { text: string }, next: string) { this.text = next; }) };
}

function region(child: unknown) {
	return { child, onMouse: () => undefined };
}

function component(content: unknown[], children: unknown[], label = "Thinking...") {
	return { hiddenThinkingLabel: label, lastMessage: { content }, contentContainer: { children } };
}

describe("applyThinkingPreviews", () => {
	it("replaces each collapsed run's label with its preview and leaves open runs alone", () => {
		const hidden = labelRow(ANSI("Thinking..."));
		const open = { text: "Full second summary.", setText: vi.fn() };
		const target = component(
			[
				{ type: "thinking", thinking: "Reading the server first. Then the client." },
				{ type: "text", text: "Answer" },
				{ type: "thinking", thinking: "Full second summary." },
			],
			[{ spacer: true }, region(hidden), { markdown: true }, region(open)],
		);

		expect(applyThinkingPreviews(target)).toBe(true);
		expect(hidden.text).toBe(ANSI("Reading the server first."));
		expect(open.setText).not.toHaveBeenCalled();
	});

	it("changes nothing when the rows do not line up with the thinking runs", () => {
		const hidden = labelRow(ANSI("Thinking..."));
		const target = component([{ type: "thinking", thinking: "a." }, { type: "toolCall" }, { type: "thinking", thinking: "b." }], [region(hidden)]);
		expect(applyThinkingPreviews(target)).toBe(false);
		expect(hidden.setText).not.toHaveBeenCalled();
	});

	it("changes nothing without a label or message", () => {
		expect(applyThinkingPreviews({})).toBe(false);
		expect(applyThinkingPreviews(component([], [], " "))).toBe(false);
	});
});

describe("installThinkingPreviews", () => {
	function fakePrototype() {
		const calls: unknown[][] = [];
		const prototype = {
			updateContent(this: ReturnType<typeof component>, ...args: unknown[]) {
				calls.push(args);
				this.contentContainer.children = [region(labelRow(ANSI("Thinking...")))];
			},
		};
		return { prototype, calls };
	}

	it("wraps updateContent, reinstalls over itself, and restores pi's method", () => {
		const { prototype, calls } = fakePrototype();
		const original = prototype.updateContent;
		const uninstallFirst = installThinkingPreviews(prototype)!;
		const uninstall = installThinkingPreviews(prototype)!;
		const instance = Object.assign(Object.create(prototype), component([{ type: "thinking", thinking: "Planning the patch. More." }], []));

		instance.updateContent("message", true);
		expect(calls).toEqual([["message", true]]);
		expect((instance.contentContainer.children[0] as { child: { text: string } }).child.text).toBe(ANSI("Planning the patch."));

		uninstallFirst();
		expect(prototype.updateContent).not.toBe(original);
		uninstall();
		expect(prototype.updateContent).toBe(original);
	});

	it("returns undefined when there is no updateContent", () => {
		expect(installThinkingPreviews({})).toBeUndefined();
	});

	it("installs on session_start, uninstalls on shutdown, and warns once when unavailable", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler) };
		const { prototype } = fakePrototype();
		const original = prototype.updateContent;
		createThinkingPreviewExtension(prototype)(pi as never);
		handlers.get("session_start")!({}, { hasUI: true, ui: { notify: vi.fn() } });
		expect(prototype.updateContent).not.toBe(original);
		handlers.get("session_shutdown")!({}, {});
		expect(prototype.updateContent).toBe(original);

		const notify = vi.fn();
		const missing = new Map<string, (event: unknown, ctx: unknown) => void>();
		createThinkingPreviewExtension({})({ on: (name: string, handler: (event: unknown, ctx: unknown) => void) => missing.set(name, handler) } as never);
		missing.get("session_start")!({}, { hasUI: true, ui: { notify } });
		missing.get("session_start")!({}, { hasUI: true, ui: { notify } });
		expect(notify).toHaveBeenCalledOnce();
	});
});

/** The newest installed pi runtime, when this machine has one. */
function installedAssistantMessageModule(): string | undefined {
	const releases = path.join(os.homedir(), ".pi", "agent", "install", "releases");
	if (!fs.existsSync(releases)) return undefined;
	const versions = fs.readdirSync(releases).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	for (const version of versions.reverse()) {
		const file = path.join(releases, version, "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js");
		if (fs.existsSync(file)) return file;
	}
	return undefined;
}

const runtimeModule = installedAssistantMessageModule();

describe.skipIf(!runtimeModule)("with the installed pi runtime", () => {
	it("shows each collapsed run's preview and the full text after a click", async () => {
		const runtimeRoot = runtimeModule!.slice(0, runtimeModule!.indexOf("/dist/"));
		const themeModule = await import(pathToFileURL(path.join(runtimeRoot, "dist/modes/interactive/theme/theme.js")).href);
		themeModule.initTheme?.("dark", false);
		const { AssistantMessageComponent } = await import(pathToFileURL(runtimeModule!).href);
		const uninstall = installThinkingPreviews(AssistantMessageComponent.prototype)!;
		try {
			const message = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Reading the PTY loop first. It owns the descriptor." },
					{ type: "text", text: "Done." },
					{ type: "thinking", thinking: "**Checking the client**\n\nThe client connects next." },
				],
				stopReason: "stop",
			};
			const rendered = new AssistantMessageComponent(message, true);
			const plain = () => rendered.render(100).join("\n").replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");
			expect(plain()).toContain("Reading the PTY loop first.");
			expect(plain()).not.toContain("It owns the descriptor.");
			expect(plain()).toContain("Checking the client");
			expect(plain()).not.toContain("Thinking...");

			const firstRow = rendered.contentContainer.children.find((child: { onMouse?: unknown }) => typeof child.onMouse === "function");
			firstRow.handleMouse({ type: "click", button: "left" });
			expect(plain()).toContain("It owns the descriptor.");
		} finally {
			uninstall();
		}
	});
});
