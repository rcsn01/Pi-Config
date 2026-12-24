/** Connects the agent list, the subagent terminals and the chat view to Pi's terminal UI for one session. */
import { getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installOverlayInputGuard } from "../_shared/overlay-input-guard.ts";
import { AgentChat } from "./agent-chat.ts";
import { AgentList, maxVisibleRows } from "./agent-list.ts";
import { installAgentMenu } from "./agent-menu.ts";
import type { SubagentConversationControl } from "./session-execution.ts";
import type { BridgeMenu } from "./terminal-bridge.ts";
import { createTerminalSwitch, type TerminalSwitch } from "./terminal-switch.ts";

const MENU_INTERVAL_MS = 200;

export interface AgentUiControl extends SubagentConversationControl {
	/** Why this agent may not be messaged now, if it may not. */
	refusal(runId: string): string | undefined;
}

export interface AgentUi {
	/** The user sent the main agent a new prompt. */
	userMovedOn(): void;
	/** The main agent opened or closed a dialog. */
	mainWaiting(waiting: boolean): void;
	dispose(): Promise<void>;
}

export function installAgentUi(ctx: ExtensionContext, control: AgentUiControl, createSwitch: typeof createTerminalSwitch = createTerminalSwitch): AgentUi {
	let chatOpen = false;
	let chat: AgentChat | undefined;
	let waiting = false;
	let menuTimer: ReturnType<typeof setTimeout> | undefined;
	const drafts = new Map<string, string>();
	const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
	/** Show a message wherever the user is looking. */
	const notify = (text: string, level: "info" | "error") => {
		const terminal = visibleTerminal();
		if (terminal) terminal.post({ type: "notice", text, level });
		else ctx.ui.notify(text, level);
	};
	const visibleTerminal = () => control.terminals().find((terminal) => terminal.visible);

	const list = new AgentList({
		rows: control.rows,
		open(runId) {
			if (control.openable(runId)) {
				chat?.close();
				void terminals.show(runId);
			} else if (chat) chat.show(runId);
			else void openChat(runId);
		},
		main: () => chat?.close(),
		maxVisible: () => maxVisibleRows(menu.tui?.terminal?.rows),
		stop,
	});
	const menu = installAgentMenu(ctx, list, { suspended: () => chatOpen });
	const terminals: TerminalSwitch = createSwitch({
		tui: () => menu.tui,
		terminal: control.openTerminal,
		terminals: control.terminals,
		onChange: sendMenu,
		onError: (message) => notify(message, "error"),
	});

	function stop(runId: string): void {
		try { control.stop(runId); }
		catch (error) { notify(messageOf(error), "error"); }
	}
	function report(runId: string): void {
		if (!control.report(runId)) throw new Error("There is no new reply to send. The run's own result was already reported.");
		notify("Sent the reply to the main agent.", "info");
	}
	/** Keep the menu inside the open agent up to date. */
	function sendMenu(): void {
		clearTimeout(menuTimer);
		menuTimer = undefined;
		const current = terminals.current;
		if (!current) return;
		visibleTerminal()?.post({
			type: "menu", rows: control.rows(), current, mainWaiting: waiting, refusal: control.refusal(current),
		} satisfies BridgeMenu);
	}
	function changed(): void {
		if (terminals.current) menuTimer ??= setTimeout(sendMenu, MENU_INTERVAL_MS);
		else if (chat && list.current && control.openable(list.current) && !chat.hasDraft()) {
			// It was opened while queued, and its full Pi is available now.
			const runId = list.current;
			chat.close();
			void terminals.show(runId);
		} else menu.render();
	}

	async function openChat(runId: string): Promise<void> {
		if (chatOpen) return;
		chatOpen = true;
		let removeGuard: (() => void) | undefined;
		try {
			await ctx.ui.custom<void>((overlayTui, theme, _keybindings, done) => {
				chat = new AgentChat({
					tui: overlayTui, theme,
					editorTheme: { borderColor: (text) => theme.fg("borderMuted", text), selectList: getSelectListTheme() },
					runId, list, drafts,
					view: control.view,
					send: control.send,
					stop: control.stop,
					report,
					close: () => done(undefined),
				});
				return chat;
			}, {
				overlay: true,
				overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
				onHandle(handle) {
					removeGuard = installOverlayInputGuard({
						registerInputListener: (handler) => ctx.ui.onTerminalInput(handler),
						tui: menu.tui!, component: chat!, handle,
					});
				},
			});
		} catch (error) {
			ctx.ui.notify(messageOf(error), "error");
		} finally {
			removeGuard?.();
			chatOpen = false;
			chat = undefined;
			list.current = undefined;
			list.blur();
			menu.render();
		}
	}

	const unsubscribe = control.subscribe(changed);
	const removeRequests = control.onRequest((runId, event) => {
		// Only the agent on screen speaks for the user.
		if (runId !== terminals.current) return;
		if (event.type === "stop") stop(String(event.runId));
		else if (event.type === "report") {
			try { report(runId); } catch (error) { notify(messageOf(error), "error"); }
		} else if (event.type === "open") {
			const target = typeof event.runId === "string" ? event.runId : undefined;
			if (target === undefined || control.openable(target)) void terminals.show(target);
			// A queued agent has no terminal yet, only a transcript.
			else void terminals.show(undefined).then(() => openChat(target));
		}
	});

	return {
		userMovedOn() {
			list.foldFinished();
			menu.render();
		},
		mainWaiting(value) {
			waiting = value;
			if (terminals.current) sendMenu();
		},
		async dispose() {
			clearTimeout(menuTimer);
			unsubscribe();
			removeRequests();
			await terminals.dispose();
			menu.dispose();
		},
	};
}
