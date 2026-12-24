import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { resolvePiInvocation, terminateChildProcess } from "../_shared/child-process.ts";
import { createChildObservation } from "../_shared/child-observation/index.ts";
import { getObservabilityService } from "../_shared/observability.ts";
import type {
	AgentConfig,
	AgentResult,
	RunSubagentOptions,
} from "../_shared/subagent-service.ts";
import { createSubagentChildEventIngestion, type SubagentChildProcessOutcome } from "./child-event-ingestion.ts";
import { AgentTerminal, BRIDGE_FD, hostedCommand, type TerminalEvent, type TerminalSize } from "./agent-terminal.ts";
import { createRpcChild, type RpcChild } from "./rpc-child.ts";
import { CONTEXT_WINDOW_FLAG } from "./child-context-window.ts";
import {
	appendChildModelArgument,
	appendChildThinkingArgument,
	type ResolvedLaunchConfiguration,
} from "./config.ts";

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.join(EXT_DIR, "tools");
const CONTEXT_WINDOW_EXTENSION = path.join(EXT_DIR, "child-context-window.ts");
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);
const EXT_BASE = path.dirname(EXT_DIR);
const CHILD_RUNTIME_EXTENSIONS = [
	{
		name: "session-compaction",
		path: path.join(EXT_BASE, "session-compaction", "index.ts"),
	},
] as const;
const TERMINAL_BRIDGE_EXTENSION = path.join(EXT_DIR, "terminal-bridge.ts");
/**
 * What a subagent the user can open as a full Pi loads on top of its tools: the
 * screen extensions, and command review. ui-notification stays out, so agents do
 * not alert one by one. `/features` moves disabled extensions away, so missing ones are skipped.
 */
const TERMINAL_EXTENSIONS = [
	"custom-header.ts",
	...[
		"policy-permissions", "provider-usage", "session-naming", "tools-file-picker", "ui-context", "ui-footer", "ui-image-paste",
		"ui-message-history", "ui-steer-input", "ui-sticky-prompt", "ui-thinking-preview", "ui-tool-groups",
	].map((name) => path.join(name, "index.ts")),
].map((file) => path.join(EXT_BASE, file));
const CUSTOM_TOOL_EXTENSIONS: ReadonlyMap<string, string> = new Map([
	["ddg_search", path.join(EXT_BASE, "tools-web-search", "index.ts")],
	["ddg_fetch", path.join(EXT_BASE, "tools-web-fetch", "index.ts")],
	["safe_bash", path.join(TOOLS_DIR, "safe-bash.ts")],
	["repo_query", path.join(TOOLS_DIR, "repo-query.ts")],
]);

export type SpawnSubagentProcess = (
	command: string,
	args: string[],
	options: { detached?: boolean; cwd: string; env?: NodeJS.ProcessEnv; stdio: Array<"ignore" | "pipe"> },
) => ChildProcess;

/** Lets the user follow and message a child while it works, and reopen it later. */
export interface SubagentInteractiveSession {
	/** Private to one run, and created on launch. Launching again with the same directory and id continues the conversation. */
	sessionDir: string;
	sessionId: string;
	/** The task is a new message in an existing conversation, not the original assignment. */
	continues?: boolean;
	onEvent(event: unknown): void;
	/** Receives a sender while the child accepts messages, then `undefined`. */
	onSender(send: ((text: string) => void) | undefined): void;
	/** Run as a full Pi in a hidden terminal of this size instead of over RPC. */
	terminal?: { size: TerminalSize; onOpen(terminal: AgentTerminal): void };
}

/** How long a finished RPC child may take to exit after its stdin closes. */
const RPC_EXIT_GRACE_MS = 5000;

export interface SubagentChildExecutionRequest {
	agent: AgentConfig;
	task: string;
	cwd: string;
	launch: ResolvedLaunchConfiguration;
	cacheSessionId?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxOutputBytes?: number;
	onUpdate?: RunSubagentOptions["onUpdate"];
	onProgress?: RunSubagentOptions["onProgress"];
	/** Run over RPC with a saved session. Without it the child is one-shot. */
	interactive?: SubagentInteractiveSession;
}

export type SubagentChildToolDiagnostic =
	| { kind: "unmapped-tool"; tool: string }
	| { kind: "missing-tool-extension"; tool: string; path: string }
	| { kind: "missing-runtime-extension"; extension: string; path: string };

export interface SubagentChildExecution {
	inspectTools(tools: readonly string[]): readonly SubagentChildToolDiagnostic[];
	execute(request: SubagentChildExecutionRequest): Promise<AgentResult>;
	/** Reopen a finished agent's saved session as a full Pi, without a new prompt. */
	openTerminal?(request: SubagentChildExecutionRequest): Promise<AgentTerminal>;
}

export interface SubagentChildExecutionDependencies {
	spawnProcess?: SpawnSubagentProcess;
	tempRoot?: string;
	pathExists?: (path: string) => boolean;
}

interface ChildToolPlan {
	enabledTools: readonly string[];
	extensionPaths: readonly string[];
}

interface ChildToolResolution {
	plan: ChildToolPlan;
	diagnostics: readonly SubagentChildToolDiagnostic[];
}

function resolveChildTools(
	requestedTools: readonly string[],
	pathExists: (path: string) => boolean,
): ChildToolResolution {
	const enabledTools: string[] = [];
	const extensionPaths = new Set<string>();
	const diagnostics: SubagentChildToolDiagnostic[] = [];

	for (const extension of CHILD_RUNTIME_EXTENSIONS) {
		extensionPaths.add(extension.path);
		if (!pathExists(extension.path)) {
			diagnostics.push({
				kind: "missing-runtime-extension",
				extension: extension.name,
				path: extension.path,
			});
		}
	}

	for (const tool of requestedTools) {
		if (BUILTIN_TOOLS.has(tool)) {
			enabledTools.push(tool);
			continue;
		}
		const extensionPath = CUSTOM_TOOL_EXTENSIONS.get(tool);
		if (extensionPath === undefined) {
			diagnostics.push({ kind: "unmapped-tool", tool });
			continue;
		}
		enabledTools.push(tool);
		extensionPaths.add(extensionPath);
		if (!pathExists(extensionPath)) {
			diagnostics.push({ kind: "missing-tool-extension", tool, path: extensionPath });
		}
	}

	return {
		plan: { enabledTools, extensionPaths: [...extensionPaths] },
		diagnostics,
	};
}

function formatLaunchFailure(
	agentName: string,
	diagnostics: readonly SubagentChildToolDiagnostic[],
): string {
	const fragments = diagnostics.map((diagnostic) => {
		switch (diagnostic.kind) {
			case "unmapped-tool":
				return `tool ${diagnostic.tool} is unmapped`;
			case "missing-tool-extension":
				return `tool ${diagnostic.tool} extension is missing: ${diagnostic.path}`;
			case "missing-runtime-extension":
				return `runtime extension ${diagnostic.extension} is missing: ${diagnostic.path}`;
		}
	});
	return `Subagent ${agentName} cannot launch: ${fragments.join("; ")}`;
}

/** Render one child-tool diagnostic in the short status form used by status displays. */
export function formatChildToolDiagnostic(diagnostic: SubagentChildToolDiagnostic): string {
	switch (diagnostic.kind) {
		case "unmapped-tool":
			return `${diagnostic.tool} (unmapped)`;
		case "missing-tool-extension":
			return `${diagnostic.tool} (${diagnostic.path})`;
		case "missing-runtime-extension":
			return `${diagnostic.extension} (${diagnostic.path})`;
	}
}

async function buildPiArgs(
	agent: AgentConfig,
	task: string,
	launch: ResolvedLaunchConfiguration,
	tools: ChildToolPlan,
	sessionId: string | undefined,
	tempRoot: string,
	interactive: SubagentInteractiveSession | undefined,
): Promise<{ args: string[]; tempDir: string }> {
	const invocation = resolvePiInvocation();
	const tempDir = await fs.promises.mkdtemp(path.join(tempRoot, "pi-sub-"));
	try {
		const promptPath = path.join(tempDir, `${agent.name}.md`);
		await withFileMutationQueue(promptPath, async () => {
			await fs.promises.writeFile(promptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
		});

		let args = [...invocation.baseArgs, ...(interactive
			? [...(interactive.terminal ? [] : ["--mode", "rpc"]), "--session-dir", interactive.sessionDir, "--session-id", interactive.sessionId]
			: ["--mode", "json", "-p", "--no-session"]), "--no-skills"];
		if (sessionId && !interactive) args.push("--session-id", sessionId);

		args.push("--no-extensions");
		if (tools.enabledTools.length > 0) args.push("--tools", tools.enabledTools.join(","));
		else args.push("--no-tools");
		for (const extensionPath of tools.extensionPaths) args.push("--extension", extensionPath);
		if (launch.contextWindow !== undefined) {
			args.push("--extension", CONTEXT_WINDOW_EXTENSION, `--${CONTEXT_WINDOW_FLAG}`, String(launch.contextWindow));
		}

		args = appendChildModelArgument(args, launch.model);
		args = appendChildThinkingArgument(args, launch.thinkingLevel);
		args.push("--append-system-prompt", promptPath);

		if (interactive?.terminal) args.push("--extension", TERMINAL_BRIDGE_EXTENSION);

		// Interactive children receive the task as a message.
		if (interactive) return { args: [invocation.command, ...args], tempDir };
		if (task.length > 8000) {
			const taskPath = path.join(tempDir, "task.md");
			await withFileMutationQueue(taskPath, async () => {
				await fs.promises.writeFile(taskPath, `Task: ${task}`, { encoding: "utf-8", mode: 0o600 });
			});
			args.push(`@${taskPath}`);
		} else {
			args.push(`Task: ${task}`);
		}
		return { args: [invocation.command, ...args], tempDir };
	} catch (error) {
		removeTempDirectory(tempDir);
		throw error;
	}
}

function removeTempDirectory(tempDir: string | undefined): void {
	if (!tempDir) return;
	try {
		fs.rmSync(tempDir, { recursive: true, force: true });
	} catch {}
}

function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): { signal?: AbortSignal; cleanup: () => void } {
	if (!timeoutMs) return { signal, cleanup: () => undefined };
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
		() => controller.abort(new Error(`Subagent timed out after ${timeoutMs}ms`)),
		timeoutMs,
	);
	const abort = () => controller.abort(signal?.reason);
	if (signal?.aborted) controller.abort(signal.reason);
	else signal?.addEventListener("abort", abort, { once: true });
	return {
		signal: controller.signal,
		cleanup: () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			signal?.removeEventListener("abort", abort);
		},
	};
}

export function createSubagentChildExecution(
	dependencies: SubagentChildExecutionDependencies = {},
): SubagentChildExecution {
	const pathExists = dependencies.pathExists ?? fs.existsSync;

	/** Start a full Pi in a hidden terminal. It lives until its owner closes it. */
	async function launchTerminal(request: SubagentChildExecutionRequest, plan: ChildToolPlan): Promise<AgentTerminal> {
		const { agent, launch } = request;
		const interactive = request.interactive!;
		const { args, tempDir } = await buildPiArgs(
			agent, request.task, launch,
			{ ...plan, extensionPaths: [...plan.extensionPaths, ...TERMINAL_EXTENSIONS.filter(pathExists)] },
			request.cacheSessionId, dependencies.tempRoot ?? os.tmpdir(), interactive,
		);
		try {
			await fs.promises.mkdir(interactive.sessionDir, { recursive: true, mode: 0o700 });
			const observation = createChildObservation(getObservabilityService()).prepare(
				{ args, stdio: ["pipe", "pipe", "pipe"] },
				{ channel: "subagent", displayLabel: agent.name },
			);
			const stdio: Array<"ignore" | "pipe"> = [...observation.stdio];
			while (stdio.length < BRIDGE_FD) stdio.push("ignore");
			stdio.push("pipe", "pipe");
			const host = hostedCommand(interactive.terminal!.size, observation.args);
			const proc = (dependencies.spawnProcess ?? spawn)(host.command, host.args, {
				cwd: request.cwd, detached: true, stdio,
				env: { ...(observation.env ?? process.env), PI_SKIP_VERSION_CHECK: "1" },
			});
			observation.attach(proc);
			const terminal = new AgentTerminal(proc);
			// Pi reads the prompt file again on /reload, so it stays until the process exits.
			void terminal.exited.then(() => removeTempDirectory(tempDir));
			interactive.terminal!.onOpen(terminal);
			return terminal;
		} catch (error) {
			removeTempDirectory(tempDir);
			throw error;
		}
	}

	/** Run one assignment in a hidden terminal. The terminal stays open afterwards. */
	async function executeInTerminal(request: SubagentChildExecutionRequest, plan: ChildToolPlan): Promise<AgentResult> {
		const { agent, task, launch } = request;
		const interactive = request.interactive!;
		const timeout = withTimeoutSignal(request.signal, request.timeoutMs);
		try {
			await request.onProgress?.({ type: "started", agent: agent.name, task });
			timeout.signal?.throwIfAborted();
			const terminal = await launchTerminal(request, plan);
			let rpc: RpcChild;
			const ingestion = createSubagentChildEventIngestion({
				agentName: agent.name, task, model: launch.model, thinkingLevel: launch.thinkingLevel,
				maxOutputBytes: request.maxOutputBytes, onUpdate: request.onUpdate, onProgress: request.onProgress,
				onEvent(event) {
					interactive.onEvent(event);
					rpc.handleEvent(event);
				},
			});
			const outcome = await new Promise<SubagentChildProcessOutcome>((resolve) => {
				/** The user interrupted the agent while looking at it, and may still redirect it. */
				let interrupted: TerminalEvent | undefined;
				const finish = (outcome: SubagentChildProcessOutcome) => {
					unsubscribe();
					timeout.signal?.removeEventListener("abort", abort);
					interactive.onSender(undefined);
					resolve(outcome);
				};
				const abort = () => {
					const processError = String(timeout.signal!.reason ?? "Subagent cancelled");
					void terminal.close().then(() => finish({ exitCode: 1, stderr: "", processError }));
				};
				rpc = createRpcChild({
					write: (line) => terminal.post(JSON.parse(line)),
					close: () => finish(rpc.failure ? { exitCode: 1, stderr: "", processError: rpc.failure } : { exitCode: 0, stderr: "" }),
					onSender: interactive.onSender,
				});
				const unsubscribe = terminal.subscribe((event) => {
					switch (event.type) {
						case "terminal_ready":
							rpc.start(interactive.continues ? task : `Task: ${task}`);
							return;
						case "terminal_exit":
							if (timeout.signal?.aborted) return;
							return finish({ exitCode: 1, stderr: "", processError: ["The subagent's Pi exited before it finished.", terminal.exitDetail()].filter(Boolean).join("\n") });
						case "terminal_hidden":
							if (interrupted) ingestion.accept(interrupted);
							return;
						case "agent_settled":
							if (event.aborted && terminal.visible) {
								interrupted = event;
								return;
							}
							break;
						case "agent_start":
							interrupted = undefined;
					}
					ingestion.accept(event);
				});
				if (timeout.signal?.aborted) abort();
				else timeout.signal?.addEventListener("abort", abort, { once: true });
			});
			return await ingestion.finish(outcome);
		} finally {
			timeout.cleanup();
		}
	}

	function plan(agent: AgentConfig): ChildToolPlan {
		const resolution = resolveChildTools(agent.tools, pathExists);
		if (resolution.diagnostics.length > 0) throw new Error(formatLaunchFailure(agent.name, resolution.diagnostics));
		return resolution.plan;
	}

	return {
		async openTerminal(request) {
			return launchTerminal(request, plan(request.agent));
		},
		inspectTools(tools) {
			return resolveChildTools(tools, pathExists).diagnostics;
		},
		async execute(request) {
			request.signal?.throwIfAborted();
			const toolPlan = plan(request.agent);
			if (request.interactive?.terminal) return executeInTerminal(request, toolPlan);

			const { agent, task, launch } = request;
			const timeout = withTimeoutSignal(request.signal, request.timeoutMs);
			let tempDir: string | undefined;
			let cancelProcessWait: () => void = () => undefined;
			try {
				await request.onProgress?.({ type: "started", agent: agent.name, task });
				timeout.signal?.throwIfAborted();
				const prepared = await buildPiArgs(
					agent,
					task,
					launch,
					toolPlan,
					request.cacheSessionId,
					dependencies.tempRoot ?? os.tmpdir(),
					request.interactive,
				);
				tempDir = prepared.tempDir;
				if (request.interactive) await fs.promises.mkdir(request.interactive.sessionDir, { recursive: true, mode: 0o700 });
				timeout.signal?.throwIfAborted();
				const [command, ...spawnArgs] = prepared.args;
				const childObservation = createChildObservation(getObservabilityService()).prepare(
					{ args: spawnArgs, stdio: [request.interactive ? "pipe" : "ignore", "pipe", "pipe"] },
					{ channel: "subagent", displayLabel: agent.name },
				);

				let rpc: RpcChild | undefined;
				const ingestion = createSubagentChildEventIngestion({
					agentName: agent.name,
					task,
					model: launch.model,
					thinkingLevel: launch.thinkingLevel,
					maxOutputBytes: request.maxOutputBytes,
					onUpdate: request.onUpdate,
					onProgress: request.onProgress,
					...(request.interactive ? {
						onEvent: (event: unknown) => {
							request.interactive!.onEvent(event);
							rpc?.handleEvent(event);
						},
					} : {}),
				});

				let termination: Promise<void> | undefined;
				let cancelAbort: () => void = () => undefined;
				cancelProcessWait = () => cancelAbort();

				const outcome = await new Promise<SubagentChildProcessOutcome>((resolve) => {
					const spawnProcess = dependencies.spawnProcess ?? spawn;
					const proc = spawnProcess(command, childObservation.args, {
						cwd: request.cwd,
						detached: process.platform !== "win32",
						...(childObservation.env === undefined ? {} : { env: childObservation.env }),
						stdio: childObservation.stdio,
					});
					childObservation.attach(proc);
					let stderr = "";
					let settled = false;
					let drainTimer: ReturnType<typeof setTimeout> | undefined;
					let exitTimer: ReturnType<typeof setTimeout> | undefined;
					const finish = (outcome: SubagentChildProcessOutcome) => {
						if (settled) return;
						settled = true;
						if (drainTimer) clearTimeout(drainTimer);
						if (exitTimer) clearTimeout(exitTimer);
						request.interactive?.onSender(undefined);
						if (rpc && !timeout.signal?.aborted) {
							// The agent settling decides success; how the process then exited does not.
							if (rpc.completed) outcome = { ...outcome, exitCode: 0, processError: undefined };
							else if (rpc.failure) outcome = { ...outcome, exitCode: 1, processError: rpc.failure };
							else if (outcome.exitCode === 0) outcome = { ...outcome, exitCode: 1, processError: "The subagent process exited before it finished." };
						}
						resolve(timeout.signal?.aborted ? { ...outcome, exitCode: outcome.exitCode === 0 ? 1 : outcome.exitCode, processError: String(timeout.signal.reason ?? "Subagent cancelled") } : outcome);
					};

					proc.stdout!.on("data", (chunk: Buffer) => ingestion.write(chunk));
					proc.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
					proc.on("close", (code) => finish({ exitCode: code ?? 1, stderr }));
					proc.on("error", (error) => finish({ exitCode: 1, stderr, processError: error.message }));

					const stopProcess = () => {
						termination ??= terminateChildProcess(proc, { graceMs: 3000, killWaitMs: 1000, group: true });
						void termination.then(() => {
							if (settled) return;
							drainTimer = setTimeout(() => {
								proc.stdout?.destroy();
								proc.stderr?.destroy();
								finish({ exitCode: 1, stderr });
							}, 500);
						});
					};
					if (timeout.signal) {
						if (timeout.signal.aborted) stopProcess();
						else {
							timeout.signal.addEventListener("abort", stopProcess, { once: true });
							cancelAbort = () => timeout.signal?.removeEventListener("abort", stopProcess);
						}
					}
					const stdin = proc.stdin;
					if (request.interactive && stdin && !timeout.signal?.aborted) {
						// A child that dies early breaks the pipe; its exit reports the failure.
						stdin.on("error", () => undefined);
						rpc = createRpcChild({
							write: (line) => { if (stdin.writable) stdin.write(line); },
							close: () => {
								stdin.end();
								exitTimer = setTimeout(stopProcess, RPC_EXIT_GRACE_MS);
							},
							onSender: request.interactive.onSender,
						});
						rpc.start(request.interactive.continues ? task : `Task: ${task}`);
					}
				});
				cancelProcessWait();
				await termination;
				return await ingestion.finish(outcome);
			} finally {
				cancelProcessWait();
				timeout.cleanup();
				removeTempDirectory(tempDir);
			}
		},
	};
}
