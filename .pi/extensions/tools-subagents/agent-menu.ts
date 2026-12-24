/**
 * Places an agent list beneath Pi's footer and gives it the keyboard. The main
 * agent and every subagent terminal use it, so the menu behaves the same in both.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Key, matchesKey, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { hasFooterPanelHost, setFooterPanel } from "../_shared/footer-panel.ts";
import type { AgentList } from "./agent-list.ts";

const WIDGET_KEY = "subagent-list";

export interface AgentMenu {
	readonly tui: TUI | undefined;
	render(): void;
	dispose(): void;
}

export interface AgentMenuOptions {
	/** Another view has the keyboard. */
	suspended?(): boolean;
	/** Keys to act on before the list, while the prompt editor has the keyboard. Return true to consume. */
	onKey?(data: string, editorText: string): boolean;
}

export function installAgentMenu(ctx: ExtensionContext, list: AgentList, options: AgentMenuOptions = {}): AgentMenu {
	let tui: TUI | undefined;
	const render = () => tui?.requestRender();
	// A widget factory is the only extension hook that receives the TUI. The widget
	// itself draws the list only when no footer does.
	ctx.ui.setWidget(WIDGET_KEY, (widgetTui, theme) => {
		tui = widgetTui;
		return {
			render: (width) => hasFooterPanelHost() ? [] : list.render(width, theme),
			handleMouse: (event: TuiMouseEvent) =>
				event.type === "click" && event.button === "left" && list.click(event.y) ? { handled: true } : undefined,
			invalidate: () => {},
		};
	}, { placement: "belowEditor" });
	const removePanel = setFooterPanel({ render: (width, theme) => list.render(width, theme), click: (line) => list.click(line) });
	// Elapsed times change without any event.
	const ticker = setInterval(() => { if (list.hasActiveRows()) render(); }, 1000);
	ticker.unref?.();

	const removeInput = ctx.ui.onTerminalInput((data) => {
		if (!tui || options.suspended?.() || isKeyRelease(data)) return undefined;
		const editor = focusedEditor(tui);
		if (!editor) {
			// A dialog has the keyboard.
			if (list.focused) list.blur();
			return undefined;
		}
		if (options.onKey?.(data, editor.getText())) return { consume: true };
		if (list.focused) {
			const consume = list.handleKey(data);
			render();
			return consume ? { consume: true } : undefined;
		}
		if (!matchesKey(data, Key.down) || editor.getText().trim() !== "" || !list.hasRows()) return undefined;
		list.focus();
		render();
		return { consume: true };
	});

	return {
		get tui() { return tui; },
		render,
		dispose() {
			clearInterval(ticker);
			removeInput();
			removePanel();
			try { ctx.ui.setWidget(WIDGET_KEY, undefined); } catch { /* Pi may have torn down the TUI. */ }
		},
	};
}

/** Pi's prompt editor, if it has the keyboard. Dialogs wrap their own editors and lack `addToHistory`. */
function focusedEditor(tui: TUI): { getText(): string } | undefined {
	// Public on Pi's terminal class, but missing from the exported TUI interface.
	const component = (tui as TUI & { getFocusedComponent?(): unknown }).getFocusedComponent?.() as { getText?: unknown; addToHistory?: unknown } | null | undefined;
	return component && typeof component.getText === "function" && typeof component.addToHistory === "function"
		? component as { getText(): string }
		: undefined;
}
