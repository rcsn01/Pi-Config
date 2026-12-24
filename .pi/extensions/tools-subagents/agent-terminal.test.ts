import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AgentTerminal, HIDDEN_MARKER, hostedCommand } from "./agent-terminal.ts";
import { runHarness } from "./background-test-harness.ts";
import { createSubagentChildExecution } from "./child-execution.ts";
import { createSubagentRunManager } from "./subagent-runs.ts";
import { createTerminalSwitch } from "./terminal-switch.ts";
import { agent, agentResult, fakeProcess } from "./test-harness.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const root = mkdtempSync(join(tmpdir(), "agent-terminal-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A terminal over a fake process, with what the parent posted to the child. */
function fakeTerminal() {
	const process = fakeProcess(true) as any;
	const fromChild = new PassThrough(), sizes = new PassThrough();
	const posted: any[] = [];
	const channel = Object.assign(new EventEmitter(), { writable: true, write: (line: string) => { posted.push(JSON.parse(line)); return true; } });
	fromChild.on("data", (chunk) => channel.emit("data", chunk));
	process.stdio = [process.stdin, process.stdout, process.stderr, null, channel, sizes];
	const terminal = new AgentTerminal(process);
	return { process, terminal, posted, emit: (event: object) => { terminal.emit(event as any); } };
}

describe.skipIf(process.platform === "win32")("pty host", () => {
	const run = (command: string[], fd3: "ignore" | "pipe" = "ignore") => {
		const host = hostedCommand({ rows: 33, columns: 90 }, command);
		return new AgentTerminal(spawn(host.command, host.args, { detached: true, stdio: ["pipe", "pipe", "pipe", fd3, "pipe", "pipe"] }));
	};

	it.each(["ignore", "pipe"] as const)("runs a command in a terminal of the given size, with fd 3 %s", async (fd3) => {
		const terminal = run(["sh", "-c", "stty size; echo '{\"type\":\"hello\"}' >&4; read line; echo got $line; stty size; exit 3"], fd3);
		let output = ""; const events: string[] = [];
		terminal.show((chunk) => { output += chunk; });
		terminal.subscribe((event) => events.push(event.type));
		await vi.waitFor(() => expect(output).toContain("33 90"), 5000);
		terminal.resize({ rows: 20, columns: 60 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		terminal.input("word\n");
		expect(await terminal.exited).toBe(3);
		expect(output).toContain("got word"); expect(output).toContain("20 60");
		expect(events).toEqual(["hello", "terminal_exit"]);
	});

	it("stops the command when closed, and explains an early exit", async () => {
		const sleeping = run(["sleep", "30"]);
		await new Promise((resolve) => setTimeout(resolve, 200));
		await sleeping.close();
		expect(await sleeping.exited).not.toBe(0);
		const broken = run(["sh", "-c", "printf '\\033[31mNo model\\033[0m configured'; exit 1"]);
		expect(await broken.whenReady()).toBe(false);
		expect(broken.exitDetail()).toBe("No model configured");
	});
});

describe("running an assignment in a terminal", () => {
	async function launch(pathExists?: (path: string) => boolean) {
		const fake = fakeTerminal();
		const spawnProcess = vi.fn(() => fake.process);
		const execution = createSubagentChildExecution({ spawnProcess: spawnProcess as any, tempRoot: root, ...(pathExists ? { pathExists } : {}) });
		let terminal!: AgentTerminal;
		const controller = new AbortController();
		const promise = execution.execute({
			agent: agent(), task: "look", cwd: root, launch: { model: "openai/test-model" }, signal: controller.signal,
			interactive: { sessionDir: join(root, "session"), sessionId: "s1", onEvent: vi.fn(), onSender: vi.fn(), terminal: { size: { rows: 30, columns: 100 }, onOpen: (opened) => { terminal = opened; } } },
		});
		await vi.waitFor(() => expect(terminal).toBeDefined());
		return { ...fake, terminal, promise, controller, args: (spawnProcess.mock.calls as any)[0][1] as string[] };
	}
	const start = (terminal: AgentTerminal) => {
		terminal.emit({ type: "terminal_ready" });
		terminal.emit({ type: "agent_start" });
		terminal.emit({ type: "response", id: "message-0", success: true, data: { disposition: "started" } });
	};
	const say = (terminal: AgentTerminal, text: string, extra = {}) => terminal.emit({ type: "message_end", message: { role: "assistant", content: text, ...extra } });

	it("launches a full Pi with the screen extensions and command review, and keeps it open once settled", async () => {
		const h = await launch();
		const extensions = h.args.filter((_, index) => h.args[index - 1] === "--extension").join("\n");
		expect(h.args.slice(1, 3)).toEqual(["30", "100"]);
		expect(h.args).not.toContain("--mode"); expect(h.args).toContain("--no-extensions");
		for (const name of ["policy-permissions", "ui-footer", "ui-image-paste", "terminal-bridge.ts"]) expect(extensions).toContain(name);
		expect(extensions).not.toContain("ui-notification");
		start(h.terminal);
		expect(h.posted[0]).toMatchObject({ type: "prompt", message: "Task: look" });
		say(h.terminal, "Found it"); h.terminal.emit({ type: "agent_settled", aborted: false });
		expect(await h.promise).toMatchObject({ output: "Found it", exitCode: 0, progress: { status: "completed" } });
		expect(h.terminal.closed).toBe(false);
	});

	it("leaves out screen extensions that /features has moved away", async () => {
		const h = await launch((path) => !path.includes("ui-footer"));
		expect(h.args.join("\n")).not.toContain("ui-footer");
		h.process.emit("close", 1); await h.promise;
	});

	it("lets the user interrupt the agent on screen and redirect it", async () => {
		const h = await launch(); let done = false; void h.promise.then(() => { done = true; });
		start(h.terminal); h.terminal.visible = true;
		say(h.terminal, "", { errorMessage: "Operation aborted" }); h.terminal.emit({ type: "agent_settled", aborted: true });
		await tick(); expect(done).toBe(false);
		h.terminal.emit({ type: "agent_start" }); say(h.terminal, "plum"); h.terminal.emit({ type: "agent_settled", aborted: false });
		expect(await h.promise).toMatchObject({ output: "plum", progress: { status: "completed" } });
	});

	it("ends an interrupted run when the user leaves it", async () => {
		const h = await launch();
		start(h.terminal); h.terminal.visible = true;
		say(h.terminal, "", { errorMessage: "Operation aborted" }); h.terminal.emit({ type: "agent_settled", aborted: true });
		h.terminal.visible = false; h.terminal.emit({ type: "terminal_hidden" });
		expect(await h.promise).toMatchObject({ progress: { status: "failed", error: "Operation aborted" } });
	});

	it("fails when Pi exits early, and stops Pi when cancelled", async () => {
		const early = await launch(); early.process.emit("close", 0);
		expect(await early.promise).toMatchObject({ exitCode: 1, progress: { status: "failed", error: expect.stringContaining("before it finished") } });
		const cancelled = await launch(); start(cancelled.terminal);
		cancelled.controller.abort(new Error("Stopped by the user"));
		expect(await cancelled.promise).toMatchObject({ exitCode: 1, progress: { error: expect.stringContaining("Stopped by the user") } });
		expect(cancelled.process.kill).toHaveBeenCalled();
	});
});

describe("tracking terminals across runs", () => {
	function harness() {
		const base = runHarness();
		const opened: ReturnType<typeof fakeTerminal>[] = [];
		const attach = (request: any) => {
			const fake = fakeTerminal(); opened.push(fake);
			request.interactive.terminal.onOpen(fake.terminal);
			fake.terminal.emit({ type: "terminal_ready" });
			return fake.terminal;
		};
		const onRequest = vi.fn();
		const child = {
			...base.child,
			execute: vi.fn((request: any) => { attach(request); return base.child.execute(request); }),
			openTerminal: vi.fn(async (request: any) => attach(request)),
		};
		const execution = { ...base.execution, runPrepared: async (request: any, onStart: any) => { onStart?.(); return child.execute(request); } };
		const manager = createSubagentRunManager({ execution, childExecution: child as any, terminalSize: () => ({ rows: 30, columns: 100 }), onRequest });
		const spawn = () => manager.spawn([{ agent: "worker", task: "t" }], { cwd: process.cwd(), sessionId: "s" })[0].runId;
		return { ...base, manager, spawn, opened, child, onRequest };
	}

	it("closes a finished agent nobody opened, and reopens it from its session", async () => {
		const h = harness(); const id = h.spawn(); await tick();
		expect(h.manager.openable(id)).toBe(true);
		h.opened[0].terminal.emit({ type: "user_input" });
		h.gates[0].resolve(agentResult()); const [done] = await h.manager.wait([id]);
		expect(done.userMessages).toBe(1);
		await h.opened[0].terminal.exited; await tick();
		expect(h.manager.terminals()).toEqual([]);
		expect(await h.manager.openTerminal(id)).toBe(h.opened[1].terminal);
		expect(h.child.openTerminal.mock.calls[0][0].interactive).toMatchObject({ continues: true, sessionDir: h.requests[0].interactive.sessionDir });
		expect(await h.manager.openTerminal(id)).toBe(h.opened[1].terminal);
	});

	it("keeps only the most recently viewed idle terminals", async () => {
		const h = harness(); const now = vi.spyOn(Date, "now"); let time = 1000; now.mockImplementation(() => time++);
		try {
			const ids = Array.from({ length: 6 }, h.spawn); await tick();
			for (const { terminal } of h.opened) terminal.visible = true;
			h.gates.forEach((gate) => gate.resolve(agentResult())); await h.manager.wait(ids);
			for (const { terminal } of h.opened) { terminal.visible = false; terminal.emit({ type: "terminal_hidden" }); }
			await tick(); await tick();
			expect(h.opened.map(({ terminal }) => terminal.closed)).toEqual([true, true, false, false, false, false]);
		} finally { now.mockRestore(); }
	});

	it("tracks a conversation after the run without changing its result, and shows when the agent waits for the user", async () => {
		const h = harness(); const id = h.spawn(); await tick();
		const { terminal } = h.opened[0]; terminal.visible = true;
		terminal.emit({ type: "waiting", waiting: true }); expect(h.manager.rows()[0].waiting).toBe(true);
		terminal.emit({ type: "waiting", waiting: false });
		h.gates[0].resolve(agentResult({ output: "original" })); await h.manager.wait([id]);
		terminal.emit({ type: "agent_start" }); expect(h.manager.rows()[0].chatting).toBe(true);
		terminal.emit({ type: "message_end", message: { role: "assistant", content: "4", usage: { input: 1, output: 2 } } });
		terminal.emit({ type: "agent_settled", aborted: false }); await tick();
		expect(h.manager.rows()[0]).toMatchObject({ chatting: false, tokens: 18 });
		expect(h.manager.get(id).result?.output).toBe("original");
		expect(h.manager.takeReply(id)?.result?.output).toBe("4");
		terminal.emit({ type: "report" }); expect(h.onRequest).toHaveBeenCalledWith(id, { type: "report" });
	});

	it("closes every terminal on disposal", async () => {
		const h = harness(); const id = h.spawn(); await tick(); h.opened[0].terminal.visible = true;
		h.gates[0].resolve(agentResult()); await h.manager.wait([id]);
		await h.manager.dispose();
		expect(h.opened[0].terminal.closed).toBe(true);
	});
});

describe("terminal switch", () => {
	function harness() {
		const fakes = { a: fakeTerminal(), b: fakeTerminal() } as Record<string, ReturnType<typeof fakeTerminal>>;
		for (const { terminal } of Object.values(fakes)) {
			terminal.emit({ type: "terminal_ready" });
			const post = terminal.post.bind(terminal);
			terminal.post = (message: any) => {
				post(message);
				if (message.type === "hide") setTimeout(() => (fakes.a.terminal === terminal ? fakes.a : fakes.b).process.stdout.write(`bye${HIDDEN_MARKER}`));
			};
		}
		const tui = { stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() };
		const input = Object.assign(new PassThrough(), { setRawMode: vi.fn() });
		const written: string[] = [];
		const output = Object.assign(new EventEmitter(), { rows: 30, columns: 100, write: (chunk: any) => { written.push(String(chunk)); return true; } });
		const options = {
			tui: () => tui as any, terminal: vi.fn(async (id: string) => fakes[id].terminal), terminals: () => [fakes.a.terminal, fakes.b.terminal],
			onChange: vi.fn(), onError: vi.fn(), input: input as any, output: output as any,
		};
		return { fakes, tui, input, output, written, options, view: createTerminalSwitch(options) };
	}

	it("hands the terminal over, between agents, and back", async () => {
		const h = harness();
		await h.view.show("a");
		expect(h.tui.stop).toHaveBeenCalledOnce(); expect(h.view.current).toBe("a"); expect(h.fakes.a.terminal.visible).toBe(true);
		const typed: string[] = []; h.fakes.a.process.stdin.on("data", (data: Buffer) => typed.push(String(data)));
		h.input.write("hi"); h.fakes.a.process.stdout.write("screen a"); h.fakes.b.process.stdout.write("hidden b"); await tick();
		expect(typed).toEqual(["hi"]); expect(h.written).toEqual(["screen a"]);
		await h.view.show("b");
		expect(h.fakes.a.terminal.visible).toBe(false); expect(h.tui.stop).toHaveBeenCalledOnce(); expect(h.tui.start).not.toHaveBeenCalled();
		await h.view.show(undefined);
		expect(h.tui.start).toHaveBeenCalledOnce(); expect(h.input.setRawMode).toHaveBeenLastCalledWith(false);
		expect(h.options.onChange.mock.calls).toEqual([["a"], ["b"], [undefined]]);
		expect(h.written.join("")).not.toContain("\x1b[?1049l");
		await h.view.dispose();
	});

	it("restores main when the agent on screen exits, and stays put when one cannot open", async () => {
		const h = harness();
		h.options.terminal.mockRejectedValueOnce(new Error("still starting"));
		await h.view.show("a");
		expect(h.options.onError).toHaveBeenCalledWith("still starting"); expect(h.tui.stop).not.toHaveBeenCalled();
		await h.view.show("a");
		h.fakes.a.process.emit("close", 1);
		await vi.waitFor(() => expect(h.tui.start).toHaveBeenCalledOnce());
		// The dead child could not undo its own screen modes.
		expect(h.written.join("")).toContain("\x1b[?1049l"); expect(h.view.current).toBeUndefined();
		await h.view.dispose();
	});
});
