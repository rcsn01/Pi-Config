/**
 * Child-only extension for a subagent that runs as a full Pi in a hidden
 * terminal. It reports the child's events to the main agent's process, takes
 * prompts from it, and shows the shared agent menu. See `agent-terminal.ts`.
 */
import { Socket } from "node:net";
import { getAgentDir, ProjectTrustStore, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { createLineReader } from "../_shared/child-process.ts";
import { AgentList, maxVisibleRows } from "./agent-list.ts";
import { installAgentMenu, type AgentMenu } from "./agent-menu.ts";
import { BRIDGE_FD, HIDDEN_MARKER } from "./agent-terminal.ts";
import type { SubagentRunRow } from "./subagent-runs.ts";

/** Sent by the main agent's process. */
export type BridgeCommand =
	| { type: "prompt"; id: string; message: string }
	| { type: "abort" }
	| { type: "show" }
	| { type: "hide" }
	| { type: "notice"; text: string; level: "info" | "error" }
	| BridgeMenu;
export interface BridgeMenu {
	type: "menu";
	rows: SubagentRunRow[];
	current: string;
	/** The main agent has a dialog open. */
	mainWaiting: boolean;
	/** Why typed messages are refused, if they are. */
	refusal?: string;
}

/** Survives `/new` and `/reload`, which replace this extension but not the process. */
interface Connection {
	send(message: object): void;
	receive: ((command: BridgeCommand) => void) | undefined;
	menu: BridgeMenu | undefined;
	hidden: boolean;
	announced: boolean;
}
const CONNECTION_KEY = Symbol.for("pi-config.subagent-bridge.v1");
/** How long an accepted prompt may take to start the agent before it counts as refused. */
const START_GRACE_MS = 2000;
/** Pi quits on a second Ctrl+C within this time. */
const DOUBLE_PRESS_MS = 500;

function connect(): Connection {
	const globals = globalThis as typeof globalThis & { [CONNECTION_KEY]?: Connection };
	if (globals[CONNECTION_KEY]) return globals[CONNECTION_KEY];
	const socket = new Socket({ fd: BRIDGE_FD, readable: true, writable: true });
	const connection: Connection = {
		send: (message) => { if (socket.writable) socket.write(`${JSON.stringify(message)}\n`); },
		receive: undefined, menu: undefined, hidden: false, announced: false,
	};
	const reader = createLineReader((line) => connection.receive?.(JSON.parse(line) as BridgeCommand));
	socket.on("data", (chunk) => reader.push(chunk));
	socket.on("error", () => undefined);
	// The main agent's process is gone. SIGTERM lets Pi stop its own commands.
	socket.on("close", () => process.kill(process.pid, "SIGTERM"));
	return globals[CONNECTION_KEY] = connection;
}

export default function terminalBridgeExtension(pi: ExtensionAPI): void {
	const connection = connect();
	const { send } = connection;
	let ctx: ExtensionContext | undefined;
	let menu: AgentMenu | undefined;
	let lastInterrupt = 0;
	/** Prompts sent while idle, until the agent starts. */
	const starting = new Set<string>();
	const open = (runId?: string) => send({ type: "open", runId });
	const list = new AgentList({
		rows: () => connection.menu?.rows ?? [],
		open: (runId) => { if (runId !== list.current) open(runId); },
		main: () => open(),
		stop: (runId) => send({ type: "stop", runId }),
		maxVisible: () => maxVisibleRows(menu?.tui?.terminal?.rows),
		mainWaiting: () => connection.menu?.mainWaiting ?? false,
		nextKey: "shift+tab",
	});

	function hide(): void {
		const tui = menu?.tui;
		if (!tui || connection.hidden) return;
		connection.hidden = true;
		tui.stop({ preserveScreen: true });
		process.stdout.write(HIDDEN_MARKER);
	}
	function show(): void {
		const tui = menu?.tui;
		if (!tui) return;
		// Starting again sends the real terminal the modes and queries it has not seen.
		if (!connection.hidden) tui.stop({ preserveScreen: true });
		connection.hidden = false;
		tui.start();
		tui.requestRender(true);
	}
	function prompt(id: string, message: string): void {
		const idle = ctx?.isIdle() ?? true;
		if (idle) starting.add(id);
		pi.sendUserMessage(message, { deliverAs: "steer" });
		if (!idle) return send({ type: "response", id, success: true, data: { disposition: "queued" } });
		setTimeout(() => {
			if (!starting.has(id) || !(ctx?.isIdle() ?? true)) return;
			starting.delete(id);
			send({ type: "response", id, success: false, error: "The subagent could not start. Open it to see why." });
		}, START_GRACE_MS);
	}

	connection.receive = (command) => {
		switch (command.type) {
			case "prompt": return prompt(command.id, command.message);
			case "abort": return ctx?.abort();
			case "show": return show();
			case "hide": return hide();
			case "notice": return ctx?.ui.notify(command.text, command.level);
			case "menu":
				connection.menu = command;
				list.current = command.current;
				menu?.render();
		}
	};

	// Nobody can see the trust question in a hidden terminal, so an undecided folder is not trusted.
	pi.on("project_trust", (event) => ({ trusted: new ProjectTrustStore(getAgentDir()).get(event.cwd) === null ? "no" : "undecided" }));

	pi.on("session_start", (_event, context) => {
		ctx = context;
		menu?.dispose();
		list.current = connection.menu?.current;
		menu = installAgentMenu(context, list, {
			onKey(data, editorText) {
				if (matchesKey(data, Key.shift("tab"))) {
					const next = list.neighbour(1);
					if (next && next !== list.current) open(next);
					return true;
				}
				// Suspending would stop a process no shell can resume.
				if (matchesKey(data, Key.ctrl("z"))) return true;
				if (editorText !== "") return false;
				// Quitting here would end the agent's work, so these keys go back to main.
				if (matchesKey(data, Key.ctrl("d"))) {
					open();
					return true;
				}
				if (matchesKey(data, Key.ctrl("c"))) {
					const repeated = Date.now() - lastInterrupt < DOUBLE_PRESS_MS;
					lastInterrupt = Date.now();
					if (repeated) open();
					return repeated;
				}
				return false;
			},
		});
		if (!connection.announced) send({ type: "terminal_ready" });
		connection.announced = true;
	});
	pi.on("session_shutdown", () => {
		menu?.dispose();
		menu = undefined;
	});

	pi.on("input", (event) => {
		if (event.source !== "interactive") return;
		const refusal = connection.menu?.refusal;
		if (refusal) {
			ctx?.ui.notify(refusal, "error");
			return { action: "handled" as const };
		}
		send({ type: "user_input" });
	});

	let aborted = false;
	pi.on("agent_start", () => {
		send({ type: "agent_start" });
		for (const id of starting) send({ type: "response", id, success: true, data: { disposition: "started" } });
		starting.clear();
	});
	pi.on("agent_settled", () => send({ type: "agent_settled", aborted }));
	pi.on("turn_start", () => send({ type: "turn_start" }));
	pi.on("turn_end", () => send({ type: "turn_end" }));
	pi.on("message_start", (event) => send({ type: "message_start", message: { role: event.message.role } }));
	pi.on("message_update", (event) => {
		const update = event.assistantMessageEvent;
		if (update.type === "text_delta") send({ type: "message_update", assistantMessageEvent: { type: update.type, delta: update.delta } });
	});
	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") aborted = event.message.stopReason === "aborted";
		if (event.message.role !== "toolResult") send({ type: "message_end", message: event.message });
	});
	pi.on("tool_execution_start", (event) => send({ type: "tool_execution_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args }));
	pi.on("tool_execution_end", (event) => send({ type: "tool_execution_end", toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError }));
	pi.on("ui_prompt_start", () => send({ type: "waiting", waiting: true }));
	pi.on("ui_prompt_end", () => send({ type: "waiting", waiting: false }));

	pi.registerCommand("report", {
		description: "Send this subagent's latest reply to the main agent",
		handler: async () => send({ type: "report" }),
	});
}
