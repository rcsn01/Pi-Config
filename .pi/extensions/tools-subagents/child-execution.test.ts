import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getObservabilityService, resetObservabilityServiceForTests } from "../_shared/observability.ts";
import { loadAgents } from "./agent-registry.ts";
import { createSubagentChildExecution, formatChildToolDiagnostic } from "./child-execution.ts";
import { agent, emitProcessResult, fakeProcess, spawnHarness } from "./test-harness.ts";

const tempRoots: string[] = [];
const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXT_BASE = path.dirname(EXT_DIR);
const SAFE_BASH_PATH = path.join(EXT_DIR, "tools", "safe-bash.ts");
const SESSION_COMPACTION_PATH = path.join(EXT_BASE, "session-compaction", "index.ts");

function tempRoot(): string {
	const directory = mkdtempSync(path.join(os.tmpdir(), "subagent-child-execution-test-"));
	tempRoots.push(directory);
	return directory;
}

async function waitForProcess(processes: unknown[]): Promise<void> {
	await vi.waitFor(() => expect(processes).toHaveLength(1));
}

function extensionArguments(args: readonly string[]): string[] {
	return args.flatMap((value, index) => value === "--extension" ? [args[index + 1]!] : []);
}

function hasPathSuffix(value: string, suffix: string): boolean {
	return path.normalize(value).endsWith(path.normalize(suffix));
}

beforeEach(() => resetObservabilityServiceForTests());

afterEach(() => {
	resetObservabilityServiceForTests();
	vi.useRealTimers();
	for (const directory of tempRoots.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("child-tool diagnostic rendering", () => {
	it("renders the short status form for every diagnostic kind", () => {
		expect(formatChildToolDiagnostic({ kind: "unmapped-tool", tool: "unknown" })).toBe("unknown (unmapped)");
		expect(formatChildToolDiagnostic({ kind: "missing-tool-extension", tool: "safe_bash", path: "/extensions/safe-bash.ts" }))
			.toBe("safe_bash (/extensions/safe-bash.ts)");
		expect(formatChildToolDiagnostic({ kind: "missing-runtime-extension", extension: "session-compaction", path: "/extensions/session-compaction/index.ts" }))
			.toBe("session-compaction (/extensions/session-compaction/index.ts)");
	});
});

describe("Subagent child execution", () => {
	it("inspects the complete known tool vocabulary", () => {
		const execution = createSubagentChildExecution({ pathExists: () => true });

		expect(execution.inspectTools([
			"read", "write", "edit", "bash", "grep", "find", "ls",
			"ddg_search", "ddg_fetch", "safe_bash", "repo_query",
		])).toEqual([]);
	});

	it("finds every bundled agent declaration launchable in this checkout", () => {
		const execution = createSubagentChildExecution();

		expect(loadAgents()).toHaveLength(5);
		for (const bundled of loadAgents()) {
			expect(execution.inspectTools(bundled.tools), bundled.name).toEqual([]);
		}
	});

	it("rejects an unmapped tool with the same inspection meaning before child lifetime", async () => {
		const root = tempRoot();
		const spawn = spawnHarness();
		const progress = vi.fn();
		const execution = createSubagentChildExecution({
			pathExists: () => true,
			spawnProcess: spawn.spawnProcess,
			tempRoot: root,
		});
		const tools = ["read", "unknown_tool"];

		expect(execution.inspectTools(tools)).toEqual([
			{ kind: "unmapped-tool", tool: "unknown_tool" },
		]);
		await expect(execution.execute({
			agent: agent({ tools }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
			onProgress: progress,
		})).rejects.toThrow("Subagent worker cannot launch: tool unknown_tool is unmapped");
		expect(spawn.spawnProcess).not.toHaveBeenCalled();
		expect(progress).not.toHaveBeenCalled();
		expect(readdirSync(root)).toEqual([]);
	});

	it("matches unknown tool names exactly without inherited object properties", () => {
		const execution = createSubagentChildExecution({ pathExists: () => true });
		const tools = ["", " read", "READ", "toString", "constructor", "__proto__"];

		expect(execution.inspectTools(tools)).toEqual([
			{ kind: "unmapped-tool", tool: "" },
			{ kind: "unmapped-tool", tool: " read" },
			{ kind: "unmapped-tool", tool: "READ" },
			{ kind: "unmapped-tool", tool: "toString" },
			{ kind: "unmapped-tool", tool: "constructor" },
			{ kind: "unmapped-tool", tool: "__proto__" },
		]);
	});

	it("rejects a missing mapped extension before spawn or private files", async () => {
		const root = tempRoot();
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({
			pathExists: (candidate) => candidate !== SAFE_BASH_PATH,
			spawnProcess: spawn.spawnProcess,
			tempRoot: root,
		});

		expect(execution.inspectTools(["safe_bash"])).toEqual([{
			kind: "missing-tool-extension",
			tool: "safe_bash",
			path: SAFE_BASH_PATH,
		}]);
		await expect(execution.execute({
			agent: agent({ tools: ["safe_bash"] }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		})).rejects.toThrow(`tool safe_bash extension is missing: ${SAFE_BASH_PATH}`);
		expect(spawn.spawnProcess).not.toHaveBeenCalled();
		expect(readdirSync(root)).toEqual([]);
	});

	it("rejects a missing mandatory runtime extension before spawn", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({
			pathExists: (candidate) => candidate !== SESSION_COMPACTION_PATH,
			spawnProcess: spawn.spawnProcess,
		});

		expect(execution.inspectTools([])).toEqual([{
			kind: "missing-runtime-extension",
			extension: "session-compaction",
			path: SESSION_COMPACTION_PATH,
		}]);
		await expect(execution.execute({
			agent: agent({ tools: [] }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		})).rejects.toThrow(`runtime extension session-compaction is missing: ${SESSION_COMPACTION_PATH}`);
		expect(spawn.spawnProcess).not.toHaveBeenCalled();
	});

	it("preserves runtime-first and requested-tool diagnostic order", async () => {
		const execution = createSubagentChildExecution({
			pathExists: (candidate) => candidate !== SESSION_COMPACTION_PATH && candidate !== SAFE_BASH_PATH,
		});
		const tools = ["unknown_tool", "safe_bash"];
		const diagnostics = [
			{ kind: "missing-runtime-extension", extension: "session-compaction", path: SESSION_COMPACTION_PATH },
			{ kind: "unmapped-tool", tool: "unknown_tool" },
			{ kind: "missing-tool-extension", tool: "safe_bash", path: SAFE_BASH_PATH },
		] as const;

		expect(execution.inspectTools(tools)).toEqual(diagnostics);
		await expect(execution.execute({
			agent: agent({ tools }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		})).rejects.toThrow(
			`Subagent worker cannot launch: runtime extension session-compaction is missing: ${SESSION_COMPACTION_PATH}; tool unknown_tool is unmapped; tool safe_bash extension is missing: ${SAFE_BASH_PATH}`,
		);
	});

	it("reports every repeated missing custom declaration", () => {
		const execution = createSubagentChildExecution({
			pathExists: (candidate) => candidate !== SAFE_BASH_PATH,
		});
		const diagnostic = { kind: "missing-tool-extension", tool: "safe_bash", path: SAFE_BASH_PATH };

		expect(execution.inspectTools(["safe_bash", "safe_bash"])).toEqual([
			diagnostic,
			diagnostic,
		]);
	});

	it("propagates path-check failures by identity before child lifetime", async () => {
		const root = tempRoot();
		const spawn = spawnHarness();
		const sentinel = new Error("filesystem unavailable");
		const execution = createSubagentChildExecution({
			pathExists: () => { throw sentinel; },
			spawnProcess: spawn.spawnProcess,
			tempRoot: root,
		});

		let inspectionError: unknown;
		try {
			execution.inspectTools(["read"]);
		} catch (error) {
			inspectionError = error;
		}
		expect(inspectionError).toBe(sentinel);
		await expect(execution.execute({
			agent: agent({ tools: ["read"] }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		})).rejects.toBe(sentinel);
		expect(spawn.spawnProcess).not.toHaveBeenCalled();
		expect(readdirSync(root)).toEqual([]);
	});

	it("launches an empty tool plan with only the mandatory runtime extension", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent({ tools: [] }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		const [, args] = spawn.spawnProcess.mock.calls[0];
		expect(args).toContain("--no-extensions");
		expect(args).toContain("--no-tools");
		expect(args).not.toContain("--tools");
		expect(extensionArguments(args)).toEqual([SESSION_COMPACTION_PATH]);
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("preserves repeated tool order while deduplicating extension paths", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const tools = ["safe_bash", "read", "safe_bash", "repo_query", "read"];
		const promise = execution.execute({
			agent: agent({ tools }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		const [, args] = spawn.spawnProcess.mock.calls[0];
		expect(args[args.indexOf("--tools") + 1]).toBe(tools.join(","));
		expect(extensionArguments(args)).toEqual([
			SESSION_COMPACTION_PATH,
			SAFE_BASH_PATH,
			path.join(EXT_DIR, "tools", "repo-query.ts"),
		]);
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("passes a configured context window through the child extension flag", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent({ tools: ["read"] }),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model", contextWindow: 200000 },
		});
		await waitForProcess(spawn.processes);
		const [, args] = spawn.spawnProcess.mock.calls[0];
		expect(extensionArguments(args)).toEqual([
			SESSION_COMPACTION_PATH,
			path.join(EXT_DIR, "child-context-window.ts"),
		]);
		expect(args[args.indexOf("--subagent-context-window") + 1]).toBe("200000");
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("builds the child command and returns output from split stdout chunks", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const progress: any[] = [];
		const promise = execution.execute({
			agent: agent(),
			task: "Inspect code",
			cwd: "/workspace",
			launch: { model: "openai/test-model", thinkingLevel: "minimal" },
			cacheSessionId: "child-session",
			onProgress: (event) => { progress.push(event); },
		});
		await waitForProcess(spawn.processes);
		const message = JSON.stringify({ type: "message_end", message: { role: "assistant", content: "Finished" } });
		emitProcessResult(spawn.processes[0], { stdout: [message.slice(0, 20), `${message.slice(20)}\n`] });
		const result = await promise;

		const [command, args, options] = spawn.spawnProcess.mock.calls[0];
		expect(command).toBe(process.execPath);
		expect(args).toEqual(expect.arrayContaining([
			"--mode", "json", "--no-session", "--session-id", "child-session",
			"--no-skills", "--no-extensions", "--tools", "read,safe_bash",
			"--model", "openai/test-model", "--thinking", "minimal", "Task: Inspect code",
		]));
		expect(args.some((value) => hasPathSuffix(value, "tools/safe-bash.ts"))).toBe(true);
		expect(args.filter((value) => hasPathSuffix(value, "session-compaction/index.ts"))).toHaveLength(1);
		expect(options.cwd).toBe("/workspace");
		expect(result).toMatchObject({ output: "Finished", exitCode: 0, progress: { status: "completed" } });
		expect(progress[0]).toMatchObject({ type: "started" });
		expect(progress.at(-1)).toMatchObject({ type: "completed", result });
		expect(progress.filter((event) => event.type === "completed" || event.type === "failed")).toHaveLength(1);
	});

	it("delivers child events through observation while capture is active", async () => {
		const observed: any[] = [];
		const unsubscribe = getObservabilityService().activate((event) => observed.push(event));
		try {
			const spawn = spawnHarness();
			const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
			const promise = execution.execute({
				agent: agent(),
				task: "observe",
				cwd: "/workspace",
				launch: { model: "openai/test-model" },
			});
			await waitForProcess(spawn.processes);
			const request = JSON.stringify({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { exact: true } });
			spawn.processes[0].stdout.write(`${request}\n`);
			spawn.processes[0].stdio[3].write("not-json\n" + JSON.stringify({ type: "agent_start" }) + "\n" + JSON.stringify({ type: "turn_start", turnIndex: 0 }) + "\n" + request.slice(0, 17));
			spawn.processes[0].stdio[3].write(request.slice(17) + "\n" + JSON.stringify({ type: "response", status: 200 }) + "\n" + JSON.stringify({ type: "assistant", message: { role: "assistant", content: "done" } }) + "\n");
			spawn.processes[0].emit("close", 0);
			await promise;

			expect(observed.map((event) => event.type)).toEqual(["agent_start", "turn_start", "request", "response", "assistant"]);
			expect(observed[2]).toMatchObject({ source: { channel: "subagent", displayLabel: "worker" }, payload: { exact: true } });
			expect(new Set(observed.map((event) => event.source.invocationId)).size).toBe(1);
		} finally {
			unsubscribe();
		}
	});

	it("keeps standard I/O unchanged while capture is inactive", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent(),
			task: "plain",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		const [, , options] = spawn.spawnProcess.mock.calls[0];
		expect(options).toEqual({ detached: process.platform !== "win32", cwd: "/workspace", stdio: ["ignore", "pipe", "pipe"] });
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("loads repo_query for explorers alongside built-in tools", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent({ name: "explorer", tools: ["read", "grep", "find", "ls", "repo_query"] }),
			task: "map the repository",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		const [, args] = spawn.spawnProcess.mock.calls[0];
		expect(args[args.indexOf("--tools") + 1]).toBe("read,grep,find,ls,repo_query");
		expect(args.some((value) => hasPathSuffix(value, "tools/repo-query.ts"))).toBe(true);
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("loads only mapped custom tools for researchers", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent({ name: "researcher", tools: ["ddg_search", "ddg_fetch"] }),
			task: "research the topic",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		const [, args] = spawn.spawnProcess.mock.calls[0];
		expect(args[args.indexOf("--tools") + 1]).toBe("ddg_search,ddg_fetch");
		expect(args).not.toContain("--no-tools");
		expect(args.filter((value) => hasPathSuffix(value, "tools-web-search/index.ts"))).toHaveLength(1);
		expect(args.filter((value) => hasPathSuffix(value, "tools-web-fetch/index.ts"))).toHaveLength(1);
		expect(args.filter((value) => hasPathSuffix(value, "session-compaction/index.ts"))).toHaveLength(1);
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("omits a cache session ID for ephemeral children", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent(),
			task: "inspect",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		const [, args] = spawn.spawnProcess.mock.calls[0];
		expect(args).toContain("--no-session");
		expect(args).not.toContain("--session-id");
		spawn.processes[0].emit("close", 0);
		await promise;
	});

	it("writes long tasks to a temporary file and removes it after execution", async () => {
		const child = fakeProcess();
		let taskPath = "";
		let taskDocument = "";
		const spawnProcess = vi.fn((_command: string, args: string[]) => {
			taskPath = args.find((value) => value.startsWith("@"))!.slice(1);
			taskDocument = readFileSync(taskPath, "utf8");
			queueMicrotask(() => child.emit("close", 0));
			return child as any;
		});
		const execution = createSubagentChildExecution({ spawnProcess: spawnProcess as any, tempRoot: tempRoot() });
		await execution.execute({
			agent: agent(),
			task: "x".repeat(8001),
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		expect(taskDocument).toBe(`Task: ${"x".repeat(8001)}`);
		expect(() => readFileSync(taskPath)).toThrow();
	});

	it("preserves streamed partial output when a child is killed", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent(),
			task: "killed",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		emitProcessResult(spawn.processes[0], {
			stdout: [
				`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Partial " } })}\n`,
				`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "update" } })}\n`,
			],
			exitCode: 143,
		});
		await expect(promise).resolves.toMatchObject({ output: "Partial update", exitCode: 143, progress: { status: "failed" } });
	});

	it("preserves partial assistant output and standard error on a non-zero exit", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent(),
			task: "fail",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		emitProcessResult(spawn.processes[0], {
			stdout: `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: "Partial result" } })}\n`,
			stderr: "child failed",
			exitCode: 2,
		});
		const result = await promise;
		expect(result.output).toBe("Partial result");
		expect(result).toMatchObject({ exitCode: 2, progress: { status: "failed", error: "child failed" } });
	});

	it("terminates on caller abort and timeout, escalating to SIGKILL after the 3-second grace", async () => {
		for (const mode of ["abort", "timeout"] as const) {
			vi.useFakeTimers();
			const child = fakeProcess();
			let spawned!: () => void;
			const spawnedPromise = new Promise<void>((resolve) => { spawned = resolve; });
			const execution = createSubagentChildExecution({
				tempRoot: tempRoot(),
				spawnProcess: (() => { spawned(); return child as any; }) as any,
			});
			const controller = new AbortController();
			const promise = execution.execute({
				agent: agent(),
				task: mode,
				cwd: "/workspace",
				launch: { model: "openai/test-model" },
				signal: mode === "abort" ? controller.signal : undefined,
				timeoutMs: mode === "timeout" ? 5 : undefined,
			});
			await spawnedPromise;
			if (mode === "abort") controller.abort(new Error("cancelled"));
			else await vi.advanceTimersByTimeAsync(5);
			expect(child.kill).toHaveBeenCalledWith("SIGTERM");
			expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
			await vi.advanceTimersByTimeAsync(2999);
			expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
			await vi.advanceTimersByTimeAsync(1);
			expect(child.kill).toHaveBeenCalledWith("SIGKILL");
			child.emit("close", 137);
			await expect(promise).resolves.toMatchObject({ exitCode: 137, progress: { status: "failed" } });
			const killCount = child.kill.mock.calls.length;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(child.kill).toHaveBeenCalledTimes(killCount);
			vi.useRealTimers();
		}
	});

	it("truncates oversized output", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent(),
			task: "large",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
			maxOutputBytes: 20,
		});
		await waitForProcess(spawn.processes);
		emitProcessResult(spawn.processes[0], {
			stdout: `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: "a".repeat(100) } })}\n`,
		});
		const result = await promise;
		expect(result).toMatchObject({ truncated: true, originalOutputBytes: 100 });
		expect(result.output).toContain("[Output truncated]");
	});

	it("settles process error events as failed results", async () => {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess, tempRoot: tempRoot() });
		const promise = execution.execute({
			agent: agent(),
			task: "error",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		});
		await waitForProcess(spawn.processes);
		spawn.processes[0].emit("error", new Error("spawn failed"));
		await expect(promise).resolves.toMatchObject({ exitCode: 1, output: "Error: spawn failed", progress: { status: "failed", error: "spawn failed" } });
	});

	it("removes temporary resources when a progress consumer rejects after process close", async () => {
		const root = tempRoot();
		const rejection = new Error("progress persistence failed");
		let promptPath = "";
		const child = fakeProcess();
		const execution = createSubagentChildExecution({
			tempRoot: root,
			spawnProcess: (_command, args) => {
				promptPath = args[args.indexOf("--append-system-prompt") + 1];
				queueMicrotask(() => child.emit("close", 0));
				return child as any;
			},
		});

		await expect(execution.execute({
			agent: agent(),
			task: "finish then reject",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
			onProgress: async (event) => {
				if (event.type === "completed") throw rejection;
			},
		})).rejects.toBe(rejection);
		expect(promptPath).not.toBe("");
		expect(existsSync(promptPath)).toBe(false);
		expect(readdirSync(root)).toEqual([]);
	});

	it("removes temporary resources when launch preparation fails", async () => {
		const root = tempRoot();
		const execution = createSubagentChildExecution({ tempRoot: root });

		await expect(execution.execute({
			agent: agent({ name: "missing/worker" }),
			task: "fail during setup",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		})).rejects.toThrow();
		expect(readdirSync(root)).toEqual([]);
	});

	it("removes temporary resources when spawning throws synchronously", async () => {
		const root = tempRoot();
		let promptPath = "";
		const execution = createSubagentChildExecution({
			tempRoot: root,
			spawnProcess: (_command, args) => {
				promptPath = args[args.indexOf("--append-system-prompt") + 1];
				throw new Error("synchronous spawn failure");
			},
		});

		await expect(execution.execute({
			agent: agent(),
			task: "fail during spawn",
			cwd: "/workspace",
			launch: { model: "openai/test-model" },
		})).rejects.toThrow("synchronous spawn failure");
		expect(promptPath).not.toBe("");
		expect(existsSync(promptPath)).toBe(false);
		expect(readdirSync(root)).toEqual([]);
	});
});

describe("background cancellation process guarantees", () => {
	it("does not prepare temporary files or spawn for pre-aborted requests", async () => {
		const root = tempRoot(); const spawn = spawnHarness(); const controller = new AbortController();
		controller.abort(new Error("pre-cancelled"));
		const execution = createSubagentChildExecution({ pathExists: () => true, tempRoot: root, spawnProcess: spawn.spawnProcess });
		await expect(execution.execute({ agent: agent(), task: "inspect", cwd: process.cwd(), launch: { model: "test/model" }, signal: controller.signal })).rejects.toThrow("pre-cancelled");
		expect(spawn.spawnProcess).not.toHaveBeenCalled(); expect(readdirSync(root)).toEqual([]);
	});
	it("cannot turn an exit-zero cancellation into success and preserves partial output", async () => {
		const root = tempRoot(); const spawn = spawnHarness(); const controller = new AbortController();
		const execution = createSubagentChildExecution({ pathExists: () => true, tempRoot: root, spawnProcess: spawn.spawnProcess });
		const promise = execution.execute({ agent: agent(), task: "inspect", cwd: process.cwd(), launch: { model: "test/model" }, signal: controller.signal });
		await waitForProcess(spawn.processes);
		spawn.processes[0].stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } }) + "\n");
		controller.abort(new Error("selected cancellation")); spawn.processes[0].emit("close", 0);
		const result = await promise;
		expect(result.progress.status).toBe("failed"); expect(result.progress.error).toContain("selected cancellation"); expect(result.output).toBe("partial");
		expect(readdirSync(root)).toEqual([]);
	});
	it("settles cancellation without close after bounded kill and pipe-drain waits", async () => {
		const root = tempRoot(); const spawn = spawnHarness(); const controller = new AbortController();
		const execution = createSubagentChildExecution({ pathExists: () => true, tempRoot: root, spawnProcess: spawn.spawnProcess });
		const promise = execution.execute({ agent: agent(), task: "inspect", cwd: process.cwd(), launch: { model: "test/model" }, signal: controller.signal });
		await waitForProcess(spawn.processes); vi.useFakeTimers(); controller.abort(new Error("cancel"));
		await vi.advanceTimersByTimeAsync(4500);
		expect((await promise).progress.status).toBe("failed"); expect(spawn.processes[0].stdout.destroyed).toBe(true); expect(readdirSync(root)).toEqual([]);
	});
	it.skipIf(process.platform === "win32")("kills a TERM-resistant descendant even when the group leader exits first", async () => {
		const { spawn } = await import("node:child_process");
		const root = tempRoot(); const controller = new AbortController();
		let leader: import("node:child_process").ChildProcess | undefined;
		let descendant = 0;
		const descendantScript = `process.on('SIGTERM',()=>{}); console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:String(process.pid)}]}})); setInterval(()=>{},1000);`;
		const parentScript = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendantScript)}],{stdio:['ignore','inherit','inherit']}); setInterval(()=>{},1000);`;
		const execution = createSubagentChildExecution({ pathExists: () => true, tempRoot: root, spawnProcess: (_command, _args, options) => {
			leader = spawn(process.execPath, ["-e", parentScript], options);
			leader.stdout!.on("data", (chunk) => { try { descendant = Number(JSON.parse(chunk.toString()).message.content[0].text); } catch {} });
			return leader;
		} });
		const running = execution.execute({ agent: agent(), task: "inspect", cwd: process.cwd(), launch: { model: "test/model" }, signal: controller.signal });
		try {
			await vi.waitFor(() => expect(descendant).toBeGreaterThan(0)); controller.abort(new Error("tree cancellation"));
			expect((await running).progress.status).toBe("failed");
			await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow(), { timeout: 2000 });
			expect(() => process.kill(leader!.pid!, 0)).toThrow();
			expect(readdirSync(root)).toEqual([]);
		} finally {
			controller.abort();
			if (leader?.pid) { try { process.kill(-leader.pid, "SIGKILL"); } catch {} }
		}
	}, 10000);
});
