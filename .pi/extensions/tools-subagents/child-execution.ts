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
const CUSTOM_TOOL_EXTENSIONS: ReadonlyMap<string, string> = new Map([
	["ddg_search", path.join(EXT_BASE, "tools-web-search", "index.ts")],
	["ddg_fetch", path.join(EXT_BASE, "tools-web-fetch", "index.ts")],
	["safe_bash", path.join(TOOLS_DIR, "safe-bash.ts")],
	["repo_query", path.join(TOOLS_DIR, "repo-query.ts")],
]);

export type SpawnSubagentProcess = (
	command: string,
	args: string[],
	options: { detached?: boolean; cwd: string; env?: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"] | ["ignore", "pipe", "pipe", "pipe"] },
) => ChildProcess;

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
}

export type SubagentChildToolDiagnostic =
	| { kind: "unmapped-tool"; tool: string }
	| { kind: "missing-tool-extension"; tool: string; path: string }
	| { kind: "missing-runtime-extension"; extension: string; path: string };

export interface SubagentChildExecution {
	inspectTools(tools: readonly string[]): readonly SubagentChildToolDiagnostic[];
	execute(request: SubagentChildExecutionRequest): Promise<AgentResult>;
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
): Promise<{ args: string[]; tempDir: string }> {
	const invocation = resolvePiInvocation();
	const tempDir = await fs.promises.mkdtemp(path.join(tempRoot, "pi-sub-"));
	try {
		const promptPath = path.join(tempDir, `${agent.name}.md`);
		await withFileMutationQueue(promptPath, async () => {
			await fs.promises.writeFile(promptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
		});

		let args = [...invocation.baseArgs, "--mode", "json", "-p", "--no-session", "--no-skills"];
		if (sessionId) args.push("--session-id", sessionId);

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
	return {
		inspectTools(tools) {
			return resolveChildTools(tools, pathExists).diagnostics;
		},
		async execute(request) {
			request.signal?.throwIfAborted();
			const resolution = resolveChildTools(request.agent.tools, pathExists);
			if (resolution.diagnostics.length > 0) {
				throw new Error(formatLaunchFailure(request.agent.name, resolution.diagnostics));
			}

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
					resolution.plan,
					request.cacheSessionId,
					dependencies.tempRoot ?? os.tmpdir(),
				);
				tempDir = prepared.tempDir;
				timeout.signal?.throwIfAborted();
				const [command, ...spawnArgs] = prepared.args;
				const childObservation = createChildObservation(getObservabilityService()).prepare(
					{ args: spawnArgs, stdio: ["ignore", "pipe", "pipe"] },
					{ channel: "subagent", displayLabel: agent.name },
				);

				const ingestion = createSubagentChildEventIngestion({
					agentName: agent.name,
					task,
					model: launch.model,
					thinkingLevel: launch.thinkingLevel,
					maxOutputBytes: request.maxOutputBytes,
					onUpdate: request.onUpdate,
					onProgress: request.onProgress,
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
					const finish = (outcome: SubagentChildProcessOutcome) => {
						if (settled) return;
						settled = true;
						if (drainTimer) clearTimeout(drainTimer);
						resolve(timeout.signal?.aborted ? { ...outcome, exitCode: outcome.exitCode === 0 ? 1 : outcome.exitCode, processError: String(timeout.signal.reason ?? "Subagent cancelled") } : outcome);
					};

					proc.stdout!.on("data", (chunk: Buffer) => ingestion.write(chunk));
					proc.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
					proc.on("close", (code) => finish({ exitCode: code ?? 1, stderr }));
					proc.on("error", (error) => finish({ exitCode: 1, stderr, processError: error.message }));

					if (timeout.signal) {
						const kill = () => {
							termination = terminateChildProcess(proc, { graceMs: 3000, killWaitMs: 1000, group: true });
							void termination.then(() => {
								if (settled) return;
								drainTimer = setTimeout(() => {
									proc.stdout?.destroy();
									proc.stderr?.destroy();
									finish({ exitCode: 1, stderr });
								}, 500);
							});
						};
						if (timeout.signal.aborted) kill();
						else {
							timeout.signal.addEventListener("abort", kill, { once: true });
							cancelAbort = () => timeout.signal?.removeEventListener("abort", kill);
						}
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
