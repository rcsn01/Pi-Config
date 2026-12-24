import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProgress, AgentResult } from "../_shared/subagent-service.ts";
import type { AgentTerminal, TerminalEvent, TerminalSize } from "./agent-terminal.ts";
import { createSubagentChildEventIngestion } from "./child-event-ingestion.ts";
import {
	formatChildToolDiagnostic,
	type SubagentChildExecution,
	type SubagentChildExecutionRequest,
	type SubagentInteractiveSession,
} from "./child-execution.ts";
import { createSubagentConversation, type ConversationEntry, type SubagentConversation } from "./conversation.ts";
import { createSubagentExecutionScheduler } from "./execution-scheduler.ts";
import type { RunSubagentBatchOptions, SubagentExecution, SubagentExecutionTask } from "./subagent-execution.ts";

export type SubagentRunStatus = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
// A type alias, not an interface: snapshots flow into AgentToolResult.structuredContent,
// which requires JsonObject assignability (interfaces lack the implicit index signature).
export type SubagentRunSnapshot = {
	runId: string;
	sessionId: string;
	agent: string;
	task: string;
	/** Short label for people. */
	description?: string;
	/** Messages the user sent the agent directly before it finished. */
	userMessages?: number;
	cwd: string;
	model: string;
	thinkingLevel?: string;
	cacheSessionId?: string;
	status: SubagentRunStatus;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	progress?: AgentProgress;
	result?: AgentResult;
	error?: string;
};
/** What the agent list shows for one run. Cheap to build on every render. */
export interface SubagentRunRow {
	runId: string;
	agent: string;
	label: string;
	model: string;
	status: SubagentRunStatus;
	/** The user is talking to an agent that had already finished. */
	chatting: boolean;
	/** The agent has a dialog open and cannot continue without the user. */
	waiting?: boolean;
	/** Start of the current work: the run, or the reply being written. */
	startedAt?: number;
	finishedAt?: number;
	tokens: number;
}
export interface SubagentRunView {
	row: SubagentRunRow;
	entries: readonly ConversationEntry[];
	queued: readonly string[];
	/** A reply from after the run finished, which the main agent has not seen. */
	hasUnreportedReply: boolean;
}
/** Finished agents the user has opened keep their terminal, so switching back is instant. Each is a whole Pi process. */
const MAX_IDLE_TERMINALS = 4;

export const isTerminalRun = (run: SubagentRunSnapshot) =>
	run.status === "completed" || run.status === "failed" || run.status === "cancelled";

/** The given description, or the most telling line of the task. */
export function runLabel(run: Pick<SubagentRunSnapshot, "task" | "description">): string {
	const description = run.description?.replace(/\s+/g, " ").trim();
	if (description) return description;
	const objective = /objective:\s*(.+)/i.exec(run.task)?.[1] ?? run.task.trim().split("\n")[0];
	return objective.split(/(?<=[.!?])\s/)[0].replace(/\s+/g, " ").trim();
}

function immutable<T>(value: T): T {
	const copy = structuredClone(value);
	function freeze(item: unknown) {
		if (item && typeof item === "object") {
			Object.values(item).forEach(freeze);
			Object.freeze(item);
		}
	}
	freeze(copy);
	return copy;
}

export function createSubagentRunManager(dependencies: {
	execution: Pick<SubagentExecution, "prepareBatch" | "runPrepared">;
	childExecution: Pick<SubagentChildExecution, "inspectTools" | "execute" | "openTerminal">;
	/** Size for hidden terminals, or undefined to run children over RPC. */
	terminalSize?: () => TerminalSize | undefined;
	/** Something the user asked for inside an agent's terminal: `open`, `stop` or `report`. */
	onRequest?: (runId: string, event: TerminalEvent) => void;
	onTerminal?: (run: SubagentRunSnapshot) => void;
	onChange?: () => void;
	/** Fires on every visible change, including streamed text. */
	onActivity?: () => void;
}) {
	interface Chat { stop(reason: Error): void; stopping: boolean; completion: Promise<void>; startedAt: number; tokens: number }
	interface Record {
		snapshot: SubagentRunSnapshot;
		controller: AbortController;
		completion: Promise<void>;
		request: SubagentChildExecutionRequest;
		conversation: SubagentConversation;
		sessionDir?: string;
		/** Present while the child accepts messages. */
		send?: (text: string) => void;
		/** Messages waiting for a child that accepts them. */
		outbox: string[];
		chat?: Chat;
		chatResult?: AgentResult;
		chatTokens: number;
		terminal?: AgentTerminal;
		opening?: Promise<AgentTerminal>;
		/** When the user last had the terminal on screen; undefined if never. */
		seenAt?: number;
		waiting: boolean;
	}
	const records = new Map<string, Record>();
	const listeners = new Set<() => void>();
	let closed = false;
	const disposal = new AbortController();
	const getRecord = (id: string) => {
		const record = records.get(id);
		if (!record) throw new Error(`Subagent run ${id} is unavailable. It may be evicted or belong to a previous runtime or branch.`);
		return record;
	};
	function changed() {
		for (const listener of listeners) listener();
		try { dependencies.onChange?.(); } catch { /* UI does not own execution. */ }
		activity();
	}
	function activity() {
		try { dependencies.onActivity?.(); } catch { /* UI does not own execution. */ }
	}
	function removeSession(record: Record) {
		if (!record.sessionDir) return;
		try { rmSync(record.sessionDir, { recursive: true, force: true }); } catch { /* The OS clears its temp directory. */ }
		record.sessionDir = undefined;
	}
	/** One saved session per run: siblings share a cache-affinity id, so they cannot share a directory. */
	function interactiveSession(record: Record, continues: boolean): SubagentInteractiveSession {
		record.sessionDir ??= join(tmpdir(), `pi-sub-session-${record.snapshot.runId}`);
		return {
			sessionDir: record.sessionDir,
			sessionId: record.snapshot.cacheSessionId ?? record.snapshot.runId,
			continues,
			...terminalOption(record),
			onEvent(event) {
				record.conversation.apply(event);
				activity();
			},
			onSender(send) {
				record.send = send;
				if (send) for (const text of record.outbox.splice(0)) send(text);
			},
		};
	}
	function terminalOption(record: Record): Pick<SubagentInteractiveSession, "terminal"> {
		const size = dependencies.terminalSize?.();
		return size ? { terminal: { size, onOpen: (terminal) => follow(record, terminal) } } : {};
	}
	/** Track an agent's terminal for as long as it lives, across the run and any conversation after it. */
	function follow(record: Record, terminal: AgentTerminal) {
		record.terminal = terminal;
		let chat: { end(event?: TerminalEvent): void; accept(event: TerminalEvent): void } | undefined;
		const startTerminalChat = () => {
			const ingestion = createSubagentChildEventIngestion({
				agentName: record.snapshot.agent, task: record.snapshot.task, model: record.snapshot.model,
				onUpdate: (progress) => { state.tokens = progress.tokens; activity(); },
			});
			let complete!: () => void;
			const state: Chat = {
				stop: () => { terminal.post({ type: "abort" }); }, stopping: false,
				completion: new Promise((resolve) => { complete = resolve; }), startedAt: Date.now(), tokens: 0,
			};
			record.chat = state;
			return {
				accept: ingestion.accept,
				end(event?: TerminalEvent) {
					chat = undefined;
					void ingestion.finish({ exitCode: 0, stderr: "" }).then((result) => {
						if (event && !event.aborted && result.progress.status === "completed") record.chatResult = structuredClone(result);
						record.chatTokens += result.progress.tokens;
						record.chat = undefined;
						complete();
						closeIdleTerminals();
						activity();
					});
				},
			};
		};
		terminal.subscribe((event) => {
			switch (event.type) {
				case "waiting": record.waiting = event.waiting === true; break;
				case "open": case "stop": case "report": dependencies.onRequest?.(record.snapshot.runId, event); return;
				case "user_input": if (!isTerminalRun(record.snapshot)) record.snapshot.userMessages = (record.snapshot.userMessages ?? 0) + 1; return;
				case "terminal_hidden":
					record.seenAt = Date.now();
					closeIdleTerminals();
					break;
				case "terminal_exit":
					if (record.terminal === terminal) record.terminal = undefined;
					record.waiting = false;
					chat?.end();
					break;
				default:
					if (event.type === "agent_start" && !chat && isTerminalRun(record.snapshot)) chat = startTerminalChat();
					chat?.accept(event);
					if (event.type === "agent_settled") chat?.end(event);
			}
			activity();
		});
	}
	/** Each terminal is a whole Pi process, so finished agents keep one only if the user is likely to return. */
	function closeIdleTerminals() {
		const idle = [...records.values()].filter((record) =>
			record.terminal && !record.terminal.ending && !record.terminal.visible && !record.opening && !record.chat && !record.waiting && isTerminalRun(record.snapshot));
		const recent = idle.filter((record) => record.seenAt !== undefined).sort((a, b) => b.seenAt! - a.seenAt!).slice(0, MAX_IDLE_TERMINALS);
		for (const record of idle) if (!recent.includes(record)) void record.terminal!.close();
	}
	async function openTerminal(record: Record): Promise<AgentTerminal> {
		if (closed) throw new Error("Background subagent admission is closed.");
		if (record.opening) return record.opening;
		if (record.terminal && !record.terminal.ending) return record.terminal;
		if (!isTerminalRun(record.snapshot) || !dependencies.childExecution.openTerminal) throw new Error("This agent is still starting. Try again in a moment.");
		if (!record.sessionDir) throw new Error("This agent never started, so there is no conversation to open.");
		const previous = record.terminal;
		record.opening = (async () => {
			// Two processes must not write one session file.
			if (previous) await previous.exited;
			const terminal = await dependencies.childExecution.openTerminal!({ ...record.request, signal: undefined, onProgress: undefined, onUpdate: undefined, interactive: interactiveSession(record, true) });
			await terminal.whenReady();
			return terminal;
		})();
		try { return await record.opening; }
		finally { record.opening = undefined; }
	}
	/** Deliver waiting messages to a finished agent through its terminal. */
	async function promptTerminal(record: Record) {
		const messages = record.outbox.splice(0);
		if (!messages.length) return;
		try {
			const terminal = await openTerminal(record);
			for (const message of messages) terminal.post({ type: "prompt", id: randomUUID(), message });
		} catch (error) {
			record.conversation.notice(String(error instanceof Error ? error.message : error), "error");
			activity();
		}
	}
	/** Reopen a finished agent for the next waiting message. The run's own result stays as reported. */
	function startChat(record: Record) {
		if (record.terminal || dependencies.terminalSize?.()) return void promptTerminal(record);
		const text = record.outbox.shift();
		if (text === undefined || record.chat) return;
		const controller = new AbortController();
		const chat: Chat = { stop: (reason) => controller.abort(reason), stopping: false, completion: Promise.resolve(), startedAt: Date.now(), tokens: 0 };
		record.chat = chat;
		chat.completion = (async () => {
			try {
				// Not scheduled: the user is waiting for this reply, and full slots can take minutes to free up.
				const result = await dependencies.childExecution.execute({
					...record.request, task: text, signal: controller.signal, onProgress: undefined,
					interactive: interactiveSession(record, true),
					onUpdate(progress) {
						chat.tokens = progress.tokens;
						activity();
					},
				});
				chat.tokens = result.progress.tokens;
				if (controller.signal.aborted) record.conversation.notice("Stopped.");
				else if (result.progress.status === "completed") record.chatResult = structuredClone(result);
				else if (result.progress.error) record.conversation.notice(result.progress.error, "error");
			} catch (error) {
				record.conversation.notice(controller.signal.aborted ? "Stopped." : String(error instanceof Error ? error.message : error), "error");
			} finally {
				record.chatTokens += chat.tokens;
				record.chat = undefined;
				if (controller.signal.aborted || closed) record.outbox = [];
				record.conversation.settle(record.outbox);
				startChat(record);
				activity();
			}
		})();
		activity();
	}
	function row(record: Record): SubagentRunRow {
		const { snapshot, chat } = record;
		return {
			runId: snapshot.runId, agent: snapshot.agent, label: runLabel(snapshot), model: snapshot.model, status: snapshot.status,
			chatting: chat !== undefined,
			waiting: record.waiting,
			startedAt: chat?.startedAt ?? snapshot.startedAt,
			finishedAt: chat ? undefined : snapshot.finishedAt,
			tokens: (snapshot.progress?.tokens ?? 0) + record.chatTokens + (chat?.tokens ?? 0),
		};
	}
	function evict() {
		const terminal = [...records.values()].filter((record) => isTerminalRun(record.snapshot) && !record.chat && !record.opening && !record.terminal?.visible);
		terminal.sort((a, b) => a.snapshot.finishedAt! - b.snapshot.finishedAt!);
		for (const record of terminal.slice(0, Math.max(0, terminal.length - 100))) {
			records.delete(record.snapshot.runId);
			void (record.terminal?.close() ?? Promise.resolve()).then(() => removeSession(record));
		}
	}
	function stopChat(chat: Chat, reason: string) {
		chat.stopping = true;
		chat.stop(new Error(reason));
	}
	const manager = {
		spawn(tasks: readonly SubagentExecutionTask[], options: RunSubagentBatchOptions & { sessionId: string }): SubagentRunSnapshot[] {
			if (closed) throw new Error("Background subagent admission is closed.");
			options.signal?.throwIfAborted();
			if (!tasks.length || tasks.length > 32) throw new Error("Submit 1–32 background tasks per invocation.");
			if ([...records.values()].filter((r) => !isTerminalRun(r.snapshot)).length + tasks.length > 64) {
				throw new Error("At most 64 unfinished background runs are allowed. Wait or cancel existing runs.");
			}
			const batch = dependencies.execution.prepareBatch(tasks, options);
			for (const request of batch.requests) {
				if (!request.task.trim()) throw new Error("Subagent task must not be blank.");
				if (!statSync(request.cwd).isDirectory()) throw new Error(`Subagent cwd is not a directory: ${request.cwd}`);
				const diagnostics = dependencies.childExecution.inspectTools(request.agent.tools);
				if (diagnostics.length) throw new Error(`Subagent ${request.agent.name} cannot launch: ${diagnostics.map(formatChildToolDiagnostic).join("; ")}`);
			}
			options.signal?.throwIfAborted();
			const admitted = batch.requests.map((request, index): Record => ({
				snapshot: {
					runId: randomUUID(), sessionId: options.sessionId, agent: request.agent.name,
					task: request.task, cwd: request.cwd, model: request.launch.model,
					...(tasks[index].description?.trim() ? { description: tasks[index].description } : {}),
					thinkingLevel: request.launch.thinkingLevel, cacheSessionId: request.cacheSessionId,
					status: "queued", createdAt: Date.now(),
				}, controller: new AbortController(), completion: Promise.resolve(),
				request, conversation: createSubagentConversation(), outbox: [], chatTokens: 0, waiting: false,
			}));
			for (const record of admitted) records.set(record.snapshot.runId, record);
			// Capture acknowledgement before any scheduled callback changes live state.
			const handles = admitted.map((record) => immutable(record.snapshot));
			const local = createSubagentExecutionScheduler(batch.concurrency);
			admitted.forEach((record, index) => {
				const request = batch.requests[index];
				const finish = (result?: AgentResult, error?: unknown, rejected = false) => {
					if (isTerminalRun(record.snapshot)) return;
					record.snapshot = {
						...record.snapshot, finishedAt: Date.now(),
						status: record.controller.signal.aborted ? "cancelled" : rejected || result?.progress.status === "failed" ? "failed" : "completed",
						...(result ? { result: structuredClone(result), progress: structuredClone(result.progress) } : {}),
						...(rejected ? { error: String(error instanceof Error ? error.message : error) } : {}),
					};
					// Messages the run never read belong to the conversation after it.
					if (record.snapshot.userMessages && record.outbox.length) record.snapshot.userMessages -= record.outbox.length;
					if (record.controller.signal.aborted || closed) record.outbox = [];
					record.conversation.settle(record.outbox);
					if (rejected) record.conversation.notice(record.snapshot.error!, "error");
					// A message that arrived as the child was closing continues the conversation.
					startChat(record);
					evict();
					closeIdleTerminals();
					changed();
					try { dependencies.onTerminal?.(immutable(record.snapshot)); } catch { /* Results remain retrievable. */ }
				};
				record.completion = (async () => {
					try {
						const result = await local.run(() => dependencies.execution.runPrepared({
							...request, signal: record.controller.signal,
							interactive: interactiveSession(record, false),
							onProgress: undefined,
							onUpdate(progress) {
								if (isTerminalRun(record.snapshot)) return;
								record.snapshot.progress = structuredClone(progress);
								changed();
							},
						}, () => {
							record.snapshot.status = "running";
							record.snapshot.startedAt = Date.now();
							changed();
						}), record.controller.signal);
						finish(result);
					} catch (error) { finish(undefined, error, true); }
				})();
			});
			changed();
			return handles;
		},
		list(): SubagentRunSnapshot[] { return [...records.values()].map((record) => immutable(record.snapshot)); },
		get(id: string): SubagentRunSnapshot { return immutable(getRecord(id).snapshot); },
		rows(): SubagentRunRow[] { return [...records.values()].map(row); },
		view(id: string): SubagentRunView | undefined {
			const record = records.get(id);
			return record && {
				row: row(record), entries: record.conversation.entries(), queued: record.conversation.queued(),
				hasUnreportedReply: record.chatResult !== undefined,
			};
		},
		/** Whether the agent can be shown as a full Pi. Otherwise only its transcript can be shown. */
		openable(id: string): boolean {
			const record = records.get(id);
			if (!record) return false;
			return record.terminal !== undefined && !record.terminal.ending
				|| dependencies.terminalSize?.() !== undefined && isTerminalRun(record.snapshot) && record.sessionDir !== undefined;
		},
		openTerminal: async (id: string): Promise<AgentTerminal> => openTerminal(getRecord(id)),
		terminals(): AgentTerminal[] { return [...records.values()].flatMap((record) => record.terminal ?? []); },
		/** Message an agent directly: steers a working one, reopens a finished one. */
		send(id: string, text: string): void {
			if (closed) throw new Error("Background subagent admission is closed.");
			const record = getRecord(id);
			if (!text.trim()) throw new Error("Message must not be blank.");
			if (record.snapshot.status === "cancelling" || record.chat?.stopping) throw new Error("This agent is stopping. Try again in a moment.");
			const terminal = isTerminalRun(record.snapshot);
			if (terminal && !record.sessionDir) throw new Error("This agent never started, so there is no conversation to continue.");
			if (!terminal) record.snapshot.userMessages = (record.snapshot.userMessages ?? 0) + 1;
			record.conversation.enqueue(text);
			if (record.send) record.send(text);
			else {
				record.outbox.push(text);
				if (terminal) startChat(record);
			}
			activity();
		},
		/** Stop the current work: the run itself, or the reply to a finished agent. */
		stop(id: string): void {
			const record = getRecord(id);
			if (record.chat) stopChat(record.chat, "Stopped by the user");
			else manager.cancel([id], "Stopped by the user");
			activity();
		},
		/** The run with its latest direct reply as the result, or undefined if there is none to report. */
		takeReply(id: string): SubagentRunSnapshot | undefined {
			const record = getRecord(id);
			if (!record.chatResult) return undefined;
			const { error: _error, ...snapshot } = record.snapshot;
			const reply = immutable({ ...snapshot, status: "completed" as const, result: record.chatResult, progress: record.chatResult.progress });
			record.chatResult = undefined;
			activity();
			return reply;
		},
		validateIds(ids: readonly string[]) {
			if (!ids.length || ids.length > 32 || new Set(ids).size !== ids.length) throw new Error("runIds must contain 1–32 unique IDs.");
			ids.forEach(getRecord);
		},
		async wait(ids: readonly string[], timeoutMs = 30000, signal?: AbortSignal): Promise<SubagentRunSnapshot[]> {
			manager.validateIds(ids);
			if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300000) throw new Error("timeoutMs must be an integer from 0 through 300000.");
			// Keep references so eviction by unrelated completions cannot invalidate an active wait.
			const selected = ids.map(getRecord);
			signal?.throwIfAborted();
			disposal.signal.throwIfAborted();
			if (timeoutMs && !selected.every((r) => isTerminalRun(r.snapshot))) {
				await new Promise<void>((resolve, reject) => {
					const cleanup = () => {
						clearTimeout(timer); listeners.delete(check);
						signal?.removeEventListener("abort", abort); disposal.signal.removeEventListener("abort", abort);
					};
					const done = () => { cleanup(); resolve(); };
					const abort = () => { cleanup(); reject(signal?.reason ?? disposal.signal.reason ?? new Error("Wait aborted")); };
					const check = () => { if (selected.every((r) => isTerminalRun(r.snapshot))) done(); };
					const timer = setTimeout(done, timeoutMs);
					listeners.add(check);
					signal?.addEventListener("abort", abort, { once: true });
					disposal.signal.addEventListener("abort", abort, { once: true });
					check();
				});
			}
			return selected.map((r) => immutable(r.snapshot));
		},
		cancel(ids: readonly string[], reason = "Subagent cancelled"): SubagentRunSnapshot[] {
			manager.validateIds(ids);
			for (const id of ids) {
				const record = getRecord(id);
				if (isTerminalRun(record.snapshot)) continue;
				record.snapshot.status = "cancelling";
				record.snapshot.error = reason;
				record.controller.abort(new Error(reason));
			}
			changed();
			return ids.map(manager.get);
		},
		async cancelAll(reason: string): Promise<void> {
			const pending = [...records.values()].filter((r) => !isTerminalRun(r.snapshot));
			for (let i = 0; i < pending.length; i += 32) manager.cancel(pending.slice(i, i + 32).map((r) => r.snapshot.runId), reason);
			const chats = [...records.values()].flatMap((r) => r.chat ?? []);
			for (const chat of chats) stopChat(chat, reason);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.all([...pending, ...chats].map((work) => work.completion)),
					new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Subagent cleanup did not finish within 6 seconds.")), 6000); }),
				]);
			} finally { if (timer) clearTimeout(timer); }
		},
		close() { closed = true; },
		async dispose(reason = "Session ended") {
			closed = true;
			disposal.abort(new Error(reason));
			const opening = [...records.values()].flatMap((record) => record.opening?.catch(() => undefined) ?? []);
			try { await manager.cancelAll(reason); } finally {
				await Promise.all(opening);
				await Promise.all(manager.terminals().map((terminal) => terminal.close()));
				listeners.clear();
				records.forEach(removeSession);
			}
		},
	};
	return manager;
}
export type SubagentRunManager = ReturnType<typeof createSubagentRunManager>;
