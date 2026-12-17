import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	MouseRegion,
	Text,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	computeToolGroups,
	persistedStatuses,
	summarizeGroup,
	summaryText,
	type GroupSummary,
	type ToolPlacement,
	type ToolStatus,
} from "./groups.ts";

/**
 * Collapsed tool rows.
 *
 * Every run of consecutive tool calls shows as one summary line, such as
 * "Read 2 files, ran 1 shell command". Clicking the line opens the run and
 * shows each tool the way pi normally draws it; clicking it again closes the
 * run. Ctrl+O (pi's expand-all) opens every run. Tools with live progress or
 * interactive answers keep their own rows.
 *
 * Each tool row is drawn by pi's ToolExecutionComponent. This extension wraps
 * every tool's renderers with `renderShell: "self"`: the first row of a run
 * draws the summary line, the others draw nothing while the run is closed.
 */

/** Tools whose rows stay as pi draws them and end a run. */
export const OWN_ROW_TOOLS: ReadonlySet<string> = new Set([
	"ask_user",
	"todo",
	"subagent",
	"subagent_status",
	"subagent_wait",
]);

const FALLBACK_PREVIEW_LINES = 10;

// Pi 1.x renderer contracts. The locally installed 0.87 declarations predate
// `registerToolRenderer`, so the shapes are declared here.
interface RenderContext {
	args: unknown;
	toolCallId: string;
	invalidate(): void;
	lastComponent: Component | undefined;
	state: Record<string, unknown>;
	cwd: string;
	executionStarted: boolean;
	argsComplete: boolean;
	isPartial: boolean;
	expanded: boolean;
	showImages: boolean;
	isError: boolean;
	outputPad?: number;
	[key: string]: unknown;
}

interface ToolResultLike {
	content: Array<{ type: string; text?: string }>;
	details?: unknown;
}

export interface ToolRenderers {
	renderShell?: "default" | "self";
	renderCall?: (args: any, theme: Theme, context: RenderContext) => Component;
	renderResult?: (result: ToolResultLike, options: ToolRenderResultOptions, theme: Theme, context: RenderContext) => Component;
}

export type ToolRendererResolver = (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;

type RendererHost = ExtensionAPI & { registerToolRenderer?: (resolver: ToolRendererResolver) => void };

/**
 * HTML export renders every tool once, with a no-op `invalidate` and images
 * off. Export rows are not grouped: each tool renders as pi would draw it.
 */
function isExportContext(context: RenderContext): boolean {
	return context.showImages === false && /^\(\)\s*=>\s*\{\s*\}$/.test(String(context.invalidate));
}

interface RowRecord {
	name: string;
	status: ToolStatus;
	/** What the row drew last; a row whose wanted signature differs is redrawn. */
	signature?: string;
	invalidate(): void;
}

interface InnerState {
	view?: RowView;
	inner?: Record<string, unknown>;
	innerCall?: Component;
	innerResult?: Component;
	body?: Box | Container;
}

/** The row's drawing: an optional summary line, then the tool as pi draws it. */
class RowView implements Component {
	private readonly container = new Container();
	private readonly header = new Text("", 0, 0);
	private readonly headerRegion: MouseRegion;

	constructor(onHeaderClick: () => void) {
		this.headerRegion = new MouseRegion(this.header, (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			onHeaderClick();
			return { handled: true };
		});
	}

	set(header: string | undefined, outputPad: number, body: Component | undefined): void {
		this.container.clear();
		if (header !== undefined) {
			this.header.setText(`${" ".repeat(outputPad)}${header}`);
			this.container.addChild(this.headerRegion);
		}
		if (body) this.container.addChild(body);
	}

	// Pi 1.x declares `readonly string[]`; the local 0.87 types use `string[]`.
	// Callers must not mutate the array either way.
	render(width: number): string[] {
		return this.container.render(width) as string[];
	}

	handleMouse(event: TuiMouseEvent) {
		return this.container.handleMouse(event);
	}

	invalidate(): void {
		this.container.invalidate();
	}
}

export function formatSummary(summary: GroupSummary, theme: Theme): string {
	const muted = (text: string) => theme.fg("muted", text);
	const count = (value: number) => theme.bold(muted(String(value)));
	const clauses = summary.phrases.map((phrase, index) => {
		const verb = index === 0 ? phrase.verb : phrase.verb.toLowerCase();
		if (!phrase.countsTimes) return `${muted(`${verb} `)}${count(phrase.count)}${muted(` ${phrase.noun}`)}`;
		return phrase.count > 1
			? `${muted(`${verb} ${phrase.noun} `)}${count(phrase.count)}${muted(" times")}`
			: muted(`${verb} ${phrase.noun}`);
	});
	let text = clauses.join(muted(", "));
	if (summary.running) text += muted("…");
	if (summary.failed > 0) text += `${muted(" · ")}${theme.fg("error", `${summary.failed} failed`)}`;
	return text;
}

function fallbackCall(toolName: string, args: unknown, theme: Theme): Component {
	let argsText = "";
	try {
		argsText = JSON.stringify(args) ?? "";
	} catch {
		// Keep the tool name only.
	}
	if (argsText.length > 120) argsText = `${argsText.slice(0, 119)}…`;
	return new Text(`${theme.fg("toolTitle", theme.bold(toolName))}${argsText ? ` ${theme.fg("muted", argsText)}` : ""}`, 0, 0);
}

function fallbackResult(result: ToolResultLike, expanded: boolean, theme: Theme): Component | undefined {
	const output = result.content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
	if (!output) return undefined;
	const lines = output.split("\n");
	const shown = expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
	if (shown.length < lines.length) text += theme.fg("muted", `\n… (${lines.length - shown.length} more lines)`);
	return new Text(text, 0, 0);
}

export interface ToolGroupsOptions {
	/** Defers redraws; tests run them synchronously. */
	schedule?: (callback: () => void) => void;
}

export function createToolGroupsExtension(options: ToolGroupsOptions = {}) {
	const schedule = options.schedule ?? queueMicrotask;

	return function toolGroupsExtension(pi: ExtensionAPI): void {
		const host = pi as RendererHost;
		if (typeof host.registerToolRenderer !== "function") return;

		let sessionCtx: ExtensionContext | undefined;
		let streaming: unknown;
		let streamingShape = "";
		let version = 0;
		let cache: { version: number; placements: Map<string, ToolPlacement>; persisted: Map<string, ToolStatus> } | undefined;
		const rows = new Map<string, RowRecord>();
		const openGroups = new Set<string>();
		let reconcilePending = false;

		const remember = (ctx: ExtensionContext) => { sessionCtx = ctx; };
		const bump = () => {
			version++;
			scheduleReconcile();
		};

		function current() {
			if (cache?.version === version) return cache;
			let entries: unknown[] = [];
			try {
				entries = sessionCtx?.sessionManager.buildContextEntries() ?? [];
			} catch {
				// A replaced session: draw rows on their own until the next session event.
			}
			cache = {
				version,
				placements: computeToolGroups(entries, streaming, (name) => OWN_ROW_TOOLS.has(name)),
				persisted: persistedStatuses(entries),
			};
			return cache;
		}

		const statusOf = (id: string): ToolStatus =>
			rows.get(id)?.status ?? current().persisted.get(id) ?? "running";

		function placementOf(id: string, name: string): ToolPlacement {
			return current().placements.get(id) ?? { group: { id, members: [{ id, name }] }, index: 0 };
		}

		function globalExpanded(context?: RenderContext): boolean {
			try {
				const ui = sessionCtx?.ui as { getToolsExpanded?: () => boolean } | undefined;
				if (typeof ui?.getToolsExpanded === "function") return ui.getToolsExpanded();
			} catch {
				// Fall through.
			}
			return context?.expanded ?? false;
		}

		const isOpen = (groupId: string) => openGroups.has(groupId) || globalExpanded();

		function signature(placement: ToolPlacement): string {
			const open = isOpen(placement.group.id);
			if (placement.index > 0) return `member|${placement.group.id}|${open}`;
			return `header|${placement.group.id}|${open}|${summaryText(summarizeGroup(placement.group.members, statusOf))}`;
		}

		function scheduleReconcile(): void {
			if (reconcilePending) return;
			reconcilePending = true;
			schedule(() => {
				reconcilePending = false;
				for (const [id, row] of rows) {
					if (row.signature !== signature(placementOf(id, row.name))) row.invalidate();
				}
			});
		}

		function toggle(groupId: string): void {
			if (openGroups.has(groupId)) openGroups.delete(groupId);
			else openGroups.add(groupId);
			scheduleReconcile();
		}

		function record(name: string, context: RenderContext): void {
			const status: ToolStatus = context.isPartial ? "running" : context.isError ? "error" : "done";
			const row = rows.get(context.toolCallId);
			const invalidate = () => context.invalidate();
			if (!row) {
				rows.set(context.toolCallId, { name, status, invalidate });
				scheduleReconcile();
				return;
			}
			row.invalidate = invalidate;
			if (row.status !== status) {
				row.status = status;
				scheduleReconcile();
			}
		}

		function wrap(toolName: string, inner: ToolRenderers | undefined): ToolRenderers {
			const innerSelfShell = inner?.renderShell === "self";
			const innerContext = (context: RenderContext, lastComponent: Component | undefined): RenderContext => {
				const state = context.state as InnerState;
				state.inner ??= {};
				return { ...context, state: state.inner, lastComponent };
			};

			return {
				renderShell: "self",
				renderCall(args, theme, context) {
					if (isExportContext(context)) {
						if (!inner?.renderCall) throw new Error("no call renderer");
						return inner.renderCall(args, theme, context);
					}
					record(toolName, context);
					const state = context.state as InnerState;
					const placement = placementOf(context.toolCallId, toolName);
					const open = isOpen(placement.group.id);
					const outputPad = context.outputPad ?? 1;
					const view = state.view ??= new RowView(() => toggle(placementOf(context.toolCallId, toolName).group.id));

					state.innerResult = undefined;
					state.body = undefined;
					if (open) {
						let call: Component;
						try {
							call = inner?.renderCall
								? inner.renderCall(args, theme, innerContext(context, state.innerCall))
								: fallbackCall(toolName, args, theme);
						} catch {
							call = fallbackCall(toolName, args, theme);
						}
						state.innerCall = call;
						if (innerSelfShell) {
							state.body = new Container();
						} else {
							const tone = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
							state.body = new Box(outputPad, 1, (text: string) => theme.bg(tone, text));
						}
						state.body.addChild(call);
					}

					const header = placement.index === 0
						? formatSummary(summarizeGroup(placement.group.members, statusOf), theme)
						: undefined;
					view.set(header, outputPad, state.body);
					rows.get(context.toolCallId)!.signature = signature(placement);
					return view;
				},
				renderResult(result, renderOptions, theme, context) {
					if (isExportContext(context)) {
						if (!inner?.renderResult) throw new Error("no result renderer");
						return inner.renderResult(result, renderOptions, theme, context);
					}
					record(toolName, context);
					const state = context.state as InnerState;
					if (state.body) {
						let component: Component | undefined;
						try {
							component = inner?.renderResult
								? inner.renderResult(result, renderOptions, theme, innerContext(context, state.innerResult))
								: fallbackResult(result, renderOptions.expanded, theme);
						} catch {
							component = fallbackResult(result, renderOptions.expanded, theme);
						}
						state.innerResult = component;
						if (component) state.body.addChild(component);
					}
					return new Container();
				},
			};
		}

		host.registerToolRenderer((toolName, next) => {
			const inner = next();
			if (OWN_ROW_TOOLS.has(toolName)) return inner;
			return wrap(toolName, inner);
		});

		const resetSession = (ctx: ExtensionContext) => {
			remember(ctx);
			streaming = undefined;
			streamingShape = "";
			rows.clear();
			bump();
		};
		pi.on("session_start", (_event, ctx) => resetSession(ctx));
		pi.on("session_tree", (_event, ctx) => { remember(ctx); bump(); });
		pi.on("session_compact", (_event, ctx) => { remember(ctx); bump(); });

		const shapeOf = (message: unknown): string => {
			const content = (message as { content?: unknown[] }).content;
			if (!Array.isArray(content)) return "";
			return content.map((block) => {
				const value = block as { type?: string; id?: string; text?: string };
				if (value.type === "toolCall") return `t:${value.id}`;
				if (value.type === "text" && value.text?.trim()) return "x";
				return "";
			}).join(",");
		};
		// Streaming deltas arrive per token; regroup only when the message gains
		// a tool call or visible text.
		const onMessage = (message: unknown, ctx: ExtensionContext, boundary: boolean) => {
			remember(ctx);
			if ((message as { role?: string }).role !== "assistant") {
				if (boundary) bump();
				return;
			}
			const shape = shapeOf(message);
			const changed = boundary || shape !== streamingShape;
			streaming = message;
			streamingShape = shape;
			if (changed) bump();
		};
		pi.on("message_start", (event, ctx) => onMessage(event.message, ctx, true));
		pi.on("message_update", (event, ctx) => onMessage(event.message, ctx, false));
		pi.on("message_end", (event, ctx) => onMessage(event.message, ctx, true));
		pi.on("turn_end", (_event, ctx) => { remember(ctx); bump(); });
		pi.on("session_shutdown", () => {
			rows.clear();
			streaming = undefined;
		});
	};
}

export default createToolGroupsExtension();
