/**
 * The list of background subagents: one line per agent, with keyboard selection.
 * It sits beneath the footer, and at the bottom of an open agent as a menu. It holds view state only and reads rows on every render.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { UI_GLYPHS } from "../_shared/ui-style.ts";
import type { SubagentRunRow } from "./subagent-runs.ts";

export const MAX_VISIBLE = 8;

export interface AgentListActions {
	rows(): SubagentRunRow[];
	/** Open an agent, or switch to it from another one. */
	open(runId: string): void;
	/** Return to the main agent. */
	main(): void;
	stop(runId: string): void;
	/** Most agents to show at once. */
	maxVisible?(): number;
	/** The main agent has a dialog open. */
	mainWaiting?(): boolean;
	/** The key that switches to the next agent. */
	nextKey?: string;
}

/** Leaves most of a short terminal to the conversation. */
export const maxVisibleRows = (terminalRows = 40): number => Math.min(MAX_VISIBLE, Math.max(2, Math.floor(terminalRows / 4)));

export const isActiveRow = (row: SubagentRunRow): boolean =>
	row.chatting || row.status === "queued" || row.status === "running" || row.status === "cancelling";

export class AgentList {
	focused = false;
	/** The open agent; undefined while the main agent is on screen. */
	current: string | undefined;
	/** Selected run; undefined selects the "main" line. */
	private selected: string | undefined;
	private readonly dismissed = new Set<string>();
	/** Finished agents folded into one line since the user moved on. */
	private readonly folded = new Set<string>();
	/** What a click on each line of the last render does. */
	private clicks: Array<(() => void) | undefined> = [];

	constructor(private readonly actions: AgentListActions, private readonly now: () => number = Date.now) {}

	hasRows(): boolean {
		return this.known().length > 0;
	}

	hasActiveRows(): boolean {
		return this.known().some(isActiveRow);
	}

	focus(): void {
		this.focused = true;
		this.selected = this.current ?? this.shown()[0]?.runId;
	}

	/** The agent before or after the open one, wrapping around. */
	neighbour(step: 1 | -1): string | undefined {
		const rows = this.known();
		const index = rows.findIndex((row) => row.runId === this.current);
		return rows[(index + step + rows.length) % rows.length]?.runId;
	}

	blur(): void {
		this.focused = false;
		this.selected = undefined;
	}

	/** Fold away finished agents. They stay reachable by focusing the list. */
	foldFinished(): void {
		for (const row of this.known()) if (!isActiveRow(row)) this.folded.add(row.runId);
	}

	/** Handle a key while focused. Returns false when the editor should get it. */
	handleKey(data: string): boolean {
		const rows = this.shown();
		const index = rows.findIndex((row) => row.runId === this.selected);
		if (matchesKey(data, Key.up)) {
			if (index < 0) this.blur();
			else this.selected = rows[index - 1]?.runId;
			return true;
		}
		if (matchesKey(data, Key.down)) {
			this.selected = rows[Math.min(index + 1, rows.length - 1)]?.runId;
			return true;
		}
		if (matchesKey(data, Key.enter)) {
			const row = rows[index];
			this.blur();
			if (row) this.actions.open(row.runId);
			else this.actions.main();
			return true;
		}
		if (matchesKey(data, Key.escape)) {
			this.blur();
			return true;
		}
		if (data === "x" && index >= 0) {
			if (isActiveRow(rows[index])) this.actions.stop(rows[index].runId);
			else {
				this.dismissed.add(rows[index].runId);
				this.selected = (rows[index + 1] ?? rows[index - 1])?.runId;
				if (rows.length === 1) this.blur();
			}
			return true;
		}
		this.blur();
		return false;
	}

	/** Click a rendered line: an agent opens, "main" returns to it, a summary line shows everything. */
	click(line: number): boolean {
		const action = this.clicks[line];
		action?.();
		return action !== undefined;
	}

	render(width: number, theme: Theme): string[] {
		const lines: string[] = [];
		this.clicks = [];
		for (const [line, click] of this.draw(width, theme)) {
			lines.push(line);
			this.clicks.push(click);
		}
		return lines;
	}

	private draw(width: number, theme: Theme): Array<[line: string, click?: () => void]> {
		const showAll = () => { if (!this.focused) this.focus(); };
		const rows = this.shown();
		const foldedCount = this.known().length - rows.length;
		const fit = (line: string) => truncateToWidth(line, width, "…");
		if (rows.length === 0) {
			if (foldedCount === 0) return [];
			return [[""], [fit(theme.fg("dim", `  ${UI_GLYPHS.unchecked} ${foldedCount} finished agent${foldedCount === 1 ? "" : "s"} · ↓ to view`)), showAll]];
		}

		const index = rows.findIndex((row) => row.runId === this.selected);
		const anchor = this.focused ? index : rows.findIndex((row) => row.runId === this.current);
		const size = this.actions.maxVisible?.() ?? MAX_VISIBLE;
		const start = Math.min(Math.max(0, anchor - size + 1), Math.max(0, rows.length - size));
		const visible = rows.slice(start, start + size);
		const agentWidth = Math.min(20, Math.max(...rows.map((row) => visibleWidth(row.agent))));
		const mainSelected = this.focused && index < 0;
		const hint = this.focused ? "↑↓ select · enter open · x stop/remove · esc back" : this.current ? `${this.actions.nextKey ?? "tab"} next agent · ↓ or click to switch` : "↓ or click to manage";
		const lines: Array<[string, (() => void)?]> = [[""], [alignRight(
			`${cursor(theme, mainSelected)}${this.current ? theme.fg("muted", `${UI_GLYPHS.unchecked} main`) : `${UI_GLYPHS.checked} ${theme.bold("main")}`}${this.actions.mainWaiting?.() ? theme.fg("warning", ` · ${WAITING}`) : ""}`, theme.fg("dim", hint), width,
		), () => {
			this.blur();
			this.actions.main();
		}]];
		if (start > 0) lines.push([fit(theme.fg("dim", `    ↑ ${start} more`)), showAll]);
		for (const row of visible) lines.push([this.renderRow(row, agentWidth, width, theme), () => {
			this.blur();
			this.actions.open(row.runId);
		}]);
		const below = rows.length - start - visible.length;
		if (below > 0) lines.push([fit(theme.fg("dim", `    ↓ ${below} more`)), showAll]);
		if (foldedCount > 0) lines.push([fit(theme.fg("dim", `    ${foldedCount} finished earlier`)), showAll]);
		return lines;
	}

	private renderRow(row: SubagentRunRow, agentWidth: number, width: number, theme: Theme): string {
		const selected = this.focused && row.runId === this.selected;
		const agent = truncateToWidth(row.agent, agentWidth, "…");
		const name = `${agent}${" ".repeat(Math.max(0, agentWidth - visibleWidth(agent)))}  ${row.label}`;
		return alignRight(
			`${cursor(theme, selected)}${row.runId === this.current
				? `${UI_GLYPHS.checked} ${theme.bold(name)}`
				: `${rowMarker(row, theme)} ${theme.fg(selected ? "accent" : "muted", name)}`}`,
			theme.fg(row.waiting ? "warning" : "dim", describeRow(row, this.now())), width,
		);
	}

	private known(): SubagentRunRow[] {
		return this.actions.rows().filter((row) => isActiveRow(row) || row.runId === this.current || !this.dismissed.has(row.runId));
	}

	private shown(): SubagentRunRow[] {
		const known = this.known();
		return this.focused || this.current ? known : known.filter((row) => isActiveRow(row) || !this.folded.has(row.runId));
	}
}

const WAITING = "needs your answer";

const cursor = (theme: Theme, selected: boolean): string => selected ? theme.fg("accent", `${UI_GLYPHS.cursor} `) : "  ";

export function rowMarker(row: SubagentRunRow, theme: Theme): string {
	if (isActiveRow(row)) return theme.fg("muted", UI_GLYPHS.unchecked);
	return row.status === "completed" ? theme.fg("success", UI_GLYPHS.success) : theme.fg("error", UI_GLYPHS.error);
}

/** "1m 5s · ↓ 36.1k tokens", with the state first when it is not plain progress. */
export function describeRow(row: SubagentRunRow, now: number): string {
	if (row.status === "queued") return "queued";
	const parts: string[] = [];
	if (row.waiting) parts.push(WAITING);
	else if (row.chatting) parts.push("replying");
	else if (row.status === "cancelling") parts.push("stopping");
	else if (row.status === "failed" || row.status === "cancelled") parts.push(row.status);
	if (row.startedAt !== undefined) parts.push(formatElapsed((row.finishedAt ?? now) - row.startedAt));
	if (row.tokens > 0) parts.push(`↓ ${formatCount(row.tokens)} tokens`);
	return parts.join(" · ");
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const formatCount = (value: number): string => value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`;

/** `right` stays whole while it fits; `left` gives way. */
export function alignRight(left: string, right: string, width: number): string {
	const available = width - visibleWidth(right) - 2;
	if (available < 10) return truncateToWidth(left, width, "…");
	const text = truncateToWidth(left, available, "…");
	return text + " ".repeat(width - visibleWidth(text) - visibleWidth(right)) + right;
}
