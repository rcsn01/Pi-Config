/**
 * Hands the user's terminal back and forth between the main Pi and its
 * subagents' hidden terminals. Main keeps running while it is off screen.
 */
import type { TUI } from "@earendil-works/pi-tui";
import { HIDDEN_MARKER, type AgentTerminal, type TerminalSize } from "./agent-terminal.ts";

/** Undoes every mode a Pi screen turns on, for a child that could not do so itself. */
const RESET = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?2026l\x1b[?2031l\x1b[<u\x1b[>4;0m\x1b[?7h\x1b[?1049l\x1b[?25h";
const HIDE_TIMEOUT_MS = 1000;

export interface TerminalSwitchOptions {
	tui(): TUI | undefined;
	/** The agent's live terminal, started if needed. */
	terminal(runId: string): Promise<AgentTerminal>;
	/** Terminals to keep at the user's window size. */
	terminals(): readonly AgentTerminal[];
	/** The agent on screen changed; undefined means main. */
	onChange(runId: string | undefined): void;
	onError(message: string): void;
	input?: NodeJS.ReadStream;
	output?: NodeJS.WriteStream;
}

export interface TerminalSwitch {
	readonly current: string | undefined;
	/** Show an agent, or main when undefined. Requests run one at a time. */
	show(runId: string | undefined): Promise<void>;
	dispose(): Promise<void>;
}

export const terminalSize = (output: NodeJS.WriteStream = process.stdout): TerminalSize => ({ rows: output.rows || 24, columns: output.columns || 80 });

export function createTerminalSwitch(options: TerminalSwitchOptions): TerminalSwitch {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	let active: { runId: string; terminal: AgentTerminal; unsubscribe: () => void } | undefined;
	let queue: Promise<void> = Promise.resolve();

	const onInput = (data: string | Buffer) => active?.terminal.input(data);
	const onResize = () => { for (const terminal of options.terminals()) terminal.resize(terminalSize(output)); };
	const onExit = () => { output.write(RESET); };
	output.on("resize", onResize);

	function releaseMain(tui: TUI): void {
		tui.stop({ preserveScreen: true });
		input.setRawMode?.(true);
		input.resume();
		input.on("data", onInput);
		process.on("exit", onExit);
	}
	function restoreMain(): void {
		input.off("data", onInput);
		input.pause();
		input.setRawMode?.(false);
		process.off("exit", onExit);
		const tui = options.tui();
		tui?.start();
		tui?.requestRender(true);
	}
	/** Take the active agent off screen, once it has restored the terminal's modes. */
	async function hideActive(): Promise<void> {
		if (!active) return;
		const { terminal, unsubscribe } = active;
		unsubscribe();
		const hidden = !terminal.closed && await new Promise<boolean>((resolve) => {
			let seen = "";
			const finish = (value: boolean) => { clearTimeout(timer); stop(); resolve(value); };
			const timer = setTimeout(() => finish(false), HIDE_TIMEOUT_MS);
			const stop = terminal.subscribe((event) => { if (event.type === "terminal_exit") finish(false); });
			terminal.show((chunk) => {
				output.write(chunk);
				seen = (seen + chunk.toString("latin1")).slice(-(HIDDEN_MARKER.length + chunk.length));
				if (seen.includes(HIDDEN_MARKER)) finish(true);
			});
			terminal.post({ type: "hide" });
		});
		terminal.show(undefined);
		if (!hidden) output.write(RESET);
		active = undefined;
		terminal.visible = false;
		terminal.emit({ type: "terminal_hidden" });
	}

	async function change(runId: string | undefined): Promise<void> {
		if (runId === active?.runId) return;
		if (runId === undefined) {
			await hideActive();
			restoreMain();
			options.onChange(undefined);
			return;
		}
		const tui = options.tui();
		if (!tui) return;
		// Stay where we are until the agent's screen is ready to take over.
		const terminal = await options.terminal(runId);
		if (!await terminal.whenReady()) throw new Error(terminal.exitDetail() || "The subagent's terminal closed before it was ready.");
		if (active) await hideActive();
		else releaseMain(tui);
		active = {
			runId, terminal,
			unsubscribe: terminal.subscribe((event) => { if (event.type === "terminal_exit") void show(undefined); }),
		};
		terminal.visible = true;
		terminal.show((chunk) => { output.write(chunk); });
		terminal.resize(terminalSize(output));
		options.onChange(runId);
		terminal.post({ type: "show" });
		// It may have exited while the previous screen was closing.
		if (terminal.closed) await change(undefined);
	}
	function show(runId: string | undefined): Promise<void> {
		return queue = queue.then(() => change(runId)).catch((error: unknown) => {
			options.onError(error instanceof Error ? error.message : String(error));
		});
	}

	return {
		get current() { return active?.runId; },
		show,
		async dispose() {
			output.off("resize", onResize);
			await show(undefined);
		},
	};
}
