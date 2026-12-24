/**
 * The readable transcript of one background subagent, built from its child Pi
 * events. It outlives each child process, so a reopened agent keeps its history
 * on screen. It holds display data only; results stay with event ingestion.
 */
import { formatToolArgsPreview } from "./formatting.ts";

export type ConversationEntry =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; id: string; tool: string; args: string; state: "running" | "success" | "error"; output: string }
	| { kind: "notice"; text: string; tone: "dim" | "error" };

export interface SubagentConversation {
	entries(): readonly ConversationEntry[];
	/** Messages the user sent that the agent has not read yet. */
	queued(): readonly string[];
	enqueue(text: string): void;
	notice(text: string, tone?: "dim" | "error"): void;
	apply(event: unknown): void;
	/** Close open entries when a child exits. Queued messages not in `keep` were lost. */
	settle(keep: readonly string[]): void;
}

const MAX_ENTRIES = 2000;
const MAX_TOOL_OUTPUT = 4000;

export function createSubagentConversation(): SubagentConversation {
	const entries: ConversationEntry[] = [];
	let queued: string[] = [];
	let live: Extract<ConversationEntry, { kind: "assistant" }> | undefined;

	const push = (entry: ConversationEntry): void => {
		entries.push(entry);
		if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
	};
	const notice = (text: string, tone: "dim" | "error" = "dim"): void => push({ kind: "notice", text, tone });
	const findTool = (id: unknown) => {
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry.kind === "tool" && entry.id === id) return entry;
		}
		return undefined;
	};

	function endMessage(message: Record<string, any>): void {
		const text = textContent(message.content);
		if (message.role === "user") {
			const index = queued.indexOf(text);
			if (index >= 0) queued.splice(index, 1);
			push({ kind: "user", text: text.replace(/^Task: /, "") });
			return;
		}
		if (message.role !== "assistant") return;
		if (live) {
			// The final message is authoritative over the streamed text.
			if (text.trim()) live.text = text;
			live = undefined;
		} else if (text.trim()) push({ kind: "assistant", text });
		if (typeof message.errorMessage === "string" && message.errorMessage) notice(message.errorMessage, "error");
	}

	return {
		entries: () => entries,
		queued: () => queued,
		enqueue: (text) => { queued.push(text); },
		notice,
		apply(event) {
			if (!isRecord(event)) return;
			switch (event.type) {
				case "message_start":
					if (isRecord(event.message) && event.message.role === "assistant") live = undefined;
					return;
				case "message_update": {
					const update = event.assistantMessageEvent;
					if (!isRecord(update) || update.type !== "text_delta" || typeof update.delta !== "string") return;
					if (!live) {
						live = { kind: "assistant", text: "" };
						push(live);
					}
					live.text += update.delta;
					return;
				}
				case "message_end":
					if (isRecord(event.message)) endMessage(event.message);
					return;
				case "tool_execution_start":
					push({
						kind: "tool", id: String(event.toolCallId), tool: String(event.toolName),
						args: formatToolArgsPreview(isRecord(event.args) ? event.args : {}).replace(/\s+/g, " "),
						state: "running", output: "",
					});
					return;
				case "tool_execution_end": {
					const tool = findTool(event.toolCallId);
					if (!tool) return;
					tool.state = event.isError ? "error" : "success";
					const output = textContent(isRecord(event.result) ? event.result.content : undefined).trimEnd();
					tool.output = output.length > MAX_TOOL_OUTPUT ? `${output.slice(0, MAX_TOOL_OUTPUT)}\n[output shortened]` : output;
					return;
				}
				case "response":
					if (event.success === false && typeof event.error === "string") notice(event.error, "error");
			}
		},
		settle(keep) {
			live = undefined;
			for (const entry of entries) if (entry.kind === "tool" && entry.state === "running") entry.state = "error";
			const lost = queued.filter((text) => !keep.includes(text));
			queued = queued.filter((text) => keep.includes(text));
			for (const text of lost) notice(`Not delivered: ${text}`, "error");
		},
	};
}

function textContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
