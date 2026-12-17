import { describe, expect, it } from "vitest";
import { Text, type Component } from "@earendil-works/pi-tui";
import { createToolGroupsExtension, type ToolRendererResolver, type ToolRenderers } from "./index.ts";

const theme: any = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };

const INNER: Record<string, ToolRenderers> = {
	read: {
		renderCall: (args) => new Text(`read ${args.path}`, 0, 0),
		renderResult: (result, { expanded }) => new Text(expanded ? `${result.content[0]?.text} (full)` : `${result.content[0]?.text}`, 0, 0),
	},
	bash: {
		renderCall: (args) => new Text(`$ ${args.command}`, 0, 0),
		renderResult: (result) => new Text(`${result.content[0]?.text}`, 0, 0),
	},
	todo: { renderCall: () => new Text("todo list", 0, 0) },
};

function assistant(...calls: Array<[id: string, name: string]>): any {
	return {
		type: "message",
		message: { role: "assistant", content: calls.map(([id, name]) => ({ type: "toolCall", id, name, arguments: {} })) },
	};
}

function harness(entries: unknown[]) {
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	let resolver: ToolRendererResolver | undefined;
	let expandAll = false;
	const queue: Array<() => void> = [];
	const ctx: any = {
		sessionManager: { buildContextEntries: () => entries },
		ui: { getToolsExpanded: () => expandAll },
	};
	const pi: any = {
		on: (event: string, handler: (event: any, ctx: any) => unknown) => handlers.set(event, handler),
		registerToolRenderer: (value: ToolRendererResolver) => { resolver = value; },
	};
	createToolGroupsExtension({ schedule: (callback) => queue.push(callback) })(pi);
	handlers.get("session_start")!({ type: "session_start" }, ctx);
	const flush = () => {
		while (queue.length > 0) queue.shift()!();
	};

	/** Mirrors how pi's ToolExecutionComponent drives a tool row's renderers. */
	class Row {
		state: Record<string, unknown> = {};
		isPartial = true;
		isError = false;
		expanded = false;
		result?: { content: Array<{ type: string; text: string }> };
		call?: Component;
		output?: Component;
		readonly renderers: ToolRenderers;

		constructor(readonly name: string, readonly id: string, readonly args: Record<string, unknown>) {
			this.renderers = resolver!(name, () => INNER[name])!;
			this.update();
		}

		context(): any {
			return {
				args: this.args,
				toolCallId: this.id,
				invalidate: () => this.update(),
				lastComponent: undefined,
				state: this.state,
				cwd: "/",
				executionStarted: true,
				argsComplete: true,
				isPartial: this.isPartial,
				expanded: this.expanded,
				showImages: true,
				isError: this.isError,
				outputPad: 1,
			};
		}

		update(): void {
			this.expanded = expandAll || this.expanded;
			this.call = this.renderers.renderCall!(this.args, theme, this.context());
			this.output = this.result && this.renderers.renderResult
				? this.renderers.renderResult(this.result, { expanded: this.expanded, isPartial: this.isPartial }, theme, this.context())
				: undefined;
		}

		finish(text: string, isError = false): void {
			this.result = { content: [{ type: "text", text }] };
			this.isPartial = false;
			this.isError = isError;
			this.update();
		}

		lines(): string[] {
			return [...(this.call?.render(60) ?? []), ...(this.output?.render(60) ?? [])]
				.map((line) => line.trimEnd())
				.filter((line) => line !== "");
		}

		click(): void {
			this.call!.render(60);
			(this.call as any).handleMouse({ type: "click", button: "left", x: 2, y: 0, screenX: 2, screenY: 0, width: 60, height: 1, shift: false });
		}
	}

	return {
		handlers,
		ctx,
		flush,
		row: (name: string, id: string, args: Record<string, unknown> = {}) => new Row(name, id, args),
		resolve: (name: string) => resolver!(name, () => INNER[name]),
		setExpandAll(value: boolean) { expandAll = value; },
	};
}

describe("ui-tool-groups", () => {
	const entries = [assistant(["a", "read"], ["b", "read"], ["c", "bash"])];

	function finishedRun() {
		const h = harness(entries);
		const rows = [h.row("read", "a", { path: "a.ts" }), h.row("read", "b", { path: "b.ts" }), h.row("bash", "c", { command: "ls" })];
		rows[0]!.finish("A body");
		rows[1]!.finish("B body");
		rows[2]!.finish("files");
		h.flush();
		return { h, rows };
	}

	it("draws a run of tools as one summary line", () => {
		const { rows } = finishedRun();
		expect(rows.map((row) => row.lines())).toEqual([[" Read 2 files, ran 1 shell command"], [], []]);
		expect(rows[0]!.renderers.renderShell).toBe("self");
	});

	it("opens the run on click and closes it on the next click", () => {
		const { h, rows } = finishedRun();
		rows[0]!.click();
		h.flush();
		expect(rows.map((row) => row.lines())).toEqual([
			[" Read 2 files, ran 1 shell command", " read a.ts", " A body"],
			[" read b.ts", " B body"],
			[" $ ls", " files"],
		]);

		rows[0]!.click();
		h.flush();
		expect(rows.map((row) => row.lines())).toEqual([[" Read 2 files, ran 1 shell command"], [], []]);
	});

	it("opens every run with pi's expand-all toggle and passes its full view through", () => {
		const { h, rows } = finishedRun();
		h.setExpandAll(true);
		for (const row of rows) row.update();
		h.flush();
		expect(rows[0]!.lines()).toEqual([" Read 2 files, ran 1 shell command", " read a.ts", " A body (full)"]);
		expect(rows[2]!.lines()).toEqual([" $ ls", " files"]);
	});

	it("updates the summary while tools run and when one fails", () => {
		const h = harness(entries);
		const rows = [h.row("read", "a"), h.row("read", "b"), h.row("bash", "c")];
		h.flush();
		expect(rows[0]!.lines()).toEqual([" Reading 2 files, running 1 shell command…"]);

		rows[0]!.finish("A");
		rows[1]!.finish("B");
		rows[2]!.finish("boom", true);
		h.flush();
		expect(rows[0]!.lines()).toEqual([" Read 2 files, ran 1 shell command · 1 failed"]);
	});

	it("joins a tool call from the streaming message to the run", () => {
		const h = harness([assistant(["a", "read"])]);
		const first = h.row("read", "a");
		first.finish("A");
		h.flush();
		expect(first.lines()).toEqual([" Read 1 file"]);

		const streaming = assistant(["b", "bash"]).message;
		h.handlers.get("message_start")!({ message: streaming }, h.ctx);
		const second = h.row("bash", "b");
		h.flush();
		expect(first.lines()).toEqual([" Read 1 file, running 1 shell command…"]);
		expect(second.lines()).toEqual([]);
	});

	it("leaves own-row tools to pi", () => {
		const h = harness(entries);
		expect(h.resolve("todo")).toBe(INNER.todo);
	});

	it("renders each tool as pi would for HTML export", () => {
		const h = harness(entries);
		const renderers = h.resolve("read")!;
		const context: any = { toolCallId: "b", invalidate: () => { }, showImages: false, state: {}, isPartial: false, isError: false, expanded: true };
		expect(renderers.renderCall!({ path: "b.ts" }, theme, context).render(60)[0]!.trimEnd()).toBe("read b.ts");
		expect(renderers.renderResult!({ content: [{ type: "text", text: "B" }] }, { expanded: true, isPartial: false }, theme, context)
			.render(60)[0]!.trimEnd()).toBe("B (full)");
	});
});
