/**
 * Full-screen view of one background subagent at a time: its transcript, an
 * editor to message it, and the agent list as a menu to switch between them. Steering, reopening and storage belong to the run manager.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Editor, Key, Markdown, matchesKey, truncateToWidth, wrapTextWithAnsi,
	type Component, type EditorTheme, type Focusable, type TUI, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { toolStateMarker } from "../_shared/tool-result-ui.ts";
import { createSemanticMarkdownTheme } from "../_shared/transcript-card.ts";
import { alignRight, describeRow, isActiveRow, rowMarker, type AgentList } from "./agent-list.ts";
import type { ConversationEntry } from "./conversation.ts";
import type { SubagentRunView } from "./subagent-runs.ts";

const COLLAPSED_OUTPUT_LINES = 3;

export interface AgentChatOptions {
	tui: TUI;
	theme: Theme;
	editorTheme: EditorTheme;
	runId: string;
	/** Drawn at the bottom. Its `current` run follows this view. */
	list: AgentList;
	/** Unsent text by run, kept while switching and after closing. */
	drafts: Map<string, string>;
	/** Undefined once the run is no longer available. */
	view(runId: string): SubagentRunView | undefined;
	send(runId: string, text: string): void;
	stop(runId: string): void;
	/** Hand the latest reply to the main agent. */
	report(runId: string): void;
	close(): void;
}

export class AgentChat implements Component, Focusable {
	private readonly editor: Editor;
	private runId: string;
	/** First line of the agent list in the last render. */
	private listTop = Number.POSITIVE_INFINITY;
	/** Lines hidden below the visible part; 0 follows new output. */
	private scrollBack = 0;
	private bodyHeight = 1;
	private bodyLength = 0;
	private expanded = false;
	private error: string | undefined;
	private cache = new WeakMap<ConversationEntry, { key: string; lines: string[] }>();

	constructor(private readonly options: AgentChatOptions) {
		this.editor = new Editor(options.tui, options.editorTheme, { paddingX: 1 });
		this.editor.onSubmit = (text) => this.submit(text);
		this.runId = options.runId;
		this.load();
	}

	/** Switch to another agent, keeping what was typed for this one. */
	show(runId: string): void {
		if (runId === this.runId) return;
		this.saveDraft();
		this.runId = runId;
		this.load();
		this.options.tui.requestRender();
	}

	hasDraft(): boolean {
		return this.editor.getText() !== "";
	}

	close(): void {
		this.saveDraft();
		this.options.close();
	}

	private load(): void {
		this.editor.setText(this.options.drafts.get(this.runId) ?? "");
		this.scrollBack = 0;
		this.error = undefined;
		this.options.list.current = this.runId;
	}

	private saveDraft(): void {
		const draft = this.editor.getText();
		if (draft) this.options.drafts.set(this.runId, draft);
		else this.options.drafts.delete(this.runId);
	}

	get focused(): boolean { return this.editor.focused; }
	set focused(value: boolean) { this.editor.focused = value; }

	invalidate(): void {
		this.cache = new WeakMap();
		this.editor.invalidate();
	}

	handleInput(data: string): void {
		const { list } = this.options;
		if (list.focused && list.handleKey(data)) {
			this.options.tui.requestRender();
			return;
		}
		const empty = this.editor.getText() === "";
		if (matchesKey(data, Key.escape) || (matchesKey(data, Key.ctrl("c")) && empty)) {
			this.close();
			return;
		}
		if (matchesKey(data, Key.ctrl("c"))) this.editor.setText("");
		else if (matchesKey(data, Key.ctrl("x"))) this.attempt(() => this.options.stop(this.runId));
		else if (matchesKey(data, Key.ctrl("s"))) this.attempt(() => this.options.report(this.runId));
		else if (matchesKey(data, Key.ctrl("o"))) this.expanded = !this.expanded;
		else if (matchesKey(data, Key.tab)) this.show(list.neighbour(1) ?? this.runId);
		else if (matchesKey(data, Key.shift("tab"))) this.show(list.neighbour(-1) ?? this.runId);
		else if (matchesKey(data, Key.pageUp)) this.scroll(this.bodyHeight - 1);
		else if (matchesKey(data, Key.pageDown)) this.scroll(1 - this.bodyHeight);
		else if (empty && matchesKey(data, Key.up)) this.scroll(1);
		// Past the newest line, ↓ continues into the list, as it does from the main prompt.
		else if (empty && matchesKey(data, Key.down)) this.scrollBack > 0 ? this.scroll(-1) : list.focus();
		else this.editor.handleInput(data);
		this.options.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "click" && event.button === "left") {
			return this.options.list.click(event.y - this.listTop) ? { handled: true } : undefined;
		}
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.scroll(-event.wheelDelta);
		return { handled: true };
	}

	render(width: number): string[] {
		const { theme, tui } = this.options;
		const height = tui.terminal.rows;
		const view = this.options.view(this.runId);
		const rule = theme.fg("borderMuted", "─".repeat(width));
		const header = view
			? alignRight(
				` ${rowMarker(view.row, theme)} ${theme.bold(view.row.agent)}  ${view.row.label}`,
				theme.fg("dim", `${describeRow(view.row, Date.now())} · ${view.row.model} `), width,
			)
			: theme.fg("dim", " This agent is no longer available.");
		const editor = this.editor.render(width);
		const footer = [
			...(this.error ? [truncateToWidth(theme.fg("error", ` ${this.error}`), width, "…")] : []),
			...editor,
			truncateToWidth(theme.fg("dim", ` ${this.hint(view)}`), width, "…"),
		];
		const list = this.options.list.render(width, theme);

		this.bodyHeight = Math.max(1, height - 2 - footer.length - list.length);
		const body = view ? this.renderBody(view, width) : [];
		// While scrolled back, keep the same lines in view as output arrives below.
		if (this.scrollBack > 0) this.scrollBack += body.length - this.bodyLength;
		this.bodyLength = body.length;
		this.scrollBack = Math.min(Math.max(0, this.scrollBack), Math.max(0, body.length - this.bodyHeight));
		const end = body.length - this.scrollBack;
		const visible = body.slice(Math.max(0, end - this.bodyHeight), end);
		while (visible.length < this.bodyHeight) visible.push("");
		this.listTop = 2 + visible.length + footer.length;
		return [header, rule, ...visible, ...footer, ...list].slice(0, height);
	}

	private hint(view: SubagentRunView | undefined): string {
		const parts = ["esc back to main"];
		if (view) {
			parts.unshift(isActiveRow(view.row) ? "enter steer" : "enter continue the conversation");
			if (isActiveRow(view.row)) parts.push("ctrl+x stop");
			if (view.hasUnreportedReply) parts.push("ctrl+s send reply to main");
		}
		parts.push(`ctrl+o ${this.expanded ? "collapse" : "expand"} tools`);
		if (this.scrollBack > 0) parts.push(`${this.scrollBack} lines below`);
		else parts.push("pgup scroll");
		return parts.join(" · ");
	}

	private submit(text: string): void {
		if (!text.trim()) return;
		this.attempt(() => this.options.send(this.runId, text.trim()));
		// The editor clears itself on submit; give the text back if it was not sent.
		if (this.error) this.editor.setText(text);
		else this.scrollBack = 0;
	}

	private attempt(action: () => void): void {
		this.error = undefined;
		try { action(); }
		catch (error) { this.error = error instanceof Error ? error.message : String(error); }
	}

	private scroll(lines: number): void {
		this.scrollBack = Math.max(0, this.scrollBack + lines);
	}

	private renderBody(view: SubagentRunView, width: number): string[] {
		const { theme } = this.options;
		const lines: string[] = [];
		let previous: ConversationEntry | undefined;
		for (const entry of view.entries) {
			// Runs of tool calls stay together; everything else gets breathing room.
			if (previous && !(previous.kind === "tool" && entry.kind === "tool")) lines.push("");
			for (const line of this.renderEntry(entry, width)) lines.push(line);
			previous = entry;
		}
		for (const text of view.queued) lines.push("", ...block(theme.fg("dim", `${text} (queued)`), theme.fg("dim", "› "), width));
		if (lines.length === 0) lines.push(theme.fg("dim", view.row.status === "queued" ? " Waiting for a free slot." : " Starting…"));
		return lines;
	}

	private renderEntry(entry: ConversationEntry, width: number): string[] {
		// Entries change in place: text streams in, and tools finish.
		const key = `${width}:${this.expanded}:${entry.kind === "tool" ? entry.state : entry.text}`;
		const cached = this.cache.get(entry);
		if (cached?.key === key) return cached.lines;
		const lines = this.drawEntry(entry, width);
		this.cache.set(entry, { key, lines });
		return lines;
	}

	private drawEntry(entry: ConversationEntry, width: number): string[] {
		const { theme } = this.options;
		switch (entry.kind) {
			case "user":
				return block(theme.fg("userMessageText", entry.text), theme.fg("accent", "› "), width);
			case "assistant":
				return new Markdown(entry.text.trim(), 1, 0, createSemanticMarkdownTheme(theme)).render(width);
			case "notice":
				return block(theme.fg(entry.tone, entry.text), " ", width);
			case "tool": {
				const head = truncateToWidth(` ${toolStateMarker(theme, entry.state)} ${theme.fg("toolTitle", entry.tool)} ${theme.fg("dim", entry.args)}`, width, "…");
				if (!entry.output) return [head];
				const output = entry.output.split("\n");
				const shown = this.expanded ? output : output.slice(0, COLLAPSED_OUTPUT_LINES);
				const lines = shown.map((line) => truncateToWidth(theme.fg("toolOutput", `   ${line.replace(/\t/g, "  ")}`), width, "…"));
				if (shown.length < output.length) lines.push(theme.fg("dim", `   … ${output.length - shown.length} more lines`));
				return [head, ...lines];
			}
		}
	}
}

/** Wrapped text with a marker on the first line and an indent below it. */
function block(text: string, marker: string, width: number): string[] {
	const indent = marker.replace(/\x1b\[[0-9;]*m/g, "").length;
	return wrapTextWithAnsi(text, Math.max(1, width - indent - 2))
		.map((line, index) => ` ${index === 0 ? marker : " ".repeat(indent)}${line}`);
}
