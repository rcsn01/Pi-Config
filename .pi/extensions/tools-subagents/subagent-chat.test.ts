import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runHarness } from "./background-test-harness.ts";
import { createSubagentChildExecution } from "./child-execution.ts";
import { formatDirectReply, formatRunReports } from "./run-tools.ts";
import { runLabel } from "./subagent-runs.ts";
import { agent, agentResult, spawnHarness } from "./test-harness.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("talking to background subagents", () => {
	it("labels runs from the description, then the objective, then the first line", () => {
		expect(runLabel({ task: "Objective: x", description: " Wait  10 minutes " })).toBe("Wait 10 minutes");
		expect(runLabel({ task: "Objective: Map the parser. Scope: src" })).toBe("Map the parser.");
		expect(runLabel({ task: "Do this\nthen that" })).toBe("Do this");
	});

	it("steers a working agent and holds messages sent before it can listen", async () => {
		const h = runHarness(); const [run] = h.spawn();
		h.manager.send(run.runId, "early");
		const send = vi.fn();
		h.requests[0].interactive.onSender(send);
		h.manager.send(run.runId, "later");
		expect(send.mock.calls).toEqual([["early"], ["later"]]);
		h.gates[0].resolve(agentResult());
		const [done] = await h.manager.wait([run.runId]);
		expect(done.userMessages).toBe(2);
		expect(formatRunReports([done])).toContain("the user sent this subagent 2 messages directly");
		expect(h.requests).toHaveLength(1);
	});

	it("reopens a finished agent in the same session without changing its reported result", async () => {
		const h = runHarness(); const [run] = h.spawn();
		h.gates[0].resolve(agentResult({ output: "original" }));
		const [done] = await h.manager.wait([run.runId]);
		h.manager.send(run.runId, "and then?");
		expect(h.requests[1]).toMatchObject({ task: "and then?", interactive: { continues: true, sessionDir: h.requests[0].interactive.sessionDir, sessionId: h.requests[0].interactive.sessionId } });
		expect(h.manager.rows()[0]).toMatchObject({ status: "completed", chatting: true, finishedAt: undefined });
		// The main agent's view does not wait for the user's side conversation.
		expect((await h.manager.wait([run.runId]))[0]).toEqual(done);
		expect(h.manager.takeReply(run.runId)).toBeUndefined();
		h.gates[1].resolve(agentResult({ output: "reply" })); await tick();
		expect(h.manager.rows()[0]).toMatchObject({ chatting: false, tokens: 30 });
		expect(h.manager.get(run.runId)).toEqual(done);
		expect(h.terminal).toHaveBeenCalledOnce();
		const reply = h.manager.takeReply(run.runId)!;
		expect(reply.result?.output).toBe("reply");
		expect(formatDirectReply(reply)).toMatch(/user continued talking[\s\S]*reply$/);
		expect(h.manager.takeReply(run.runId)).toBeUndefined();
	});

	it("continues with a message that arrives while the child is closing", async () => {
		const h = runHarness(); const [run] = h.spawn();
		h.requests[0].interactive.onSender(vi.fn());
		h.requests[0].interactive.onSender(undefined);
		h.manager.send(run.runId, "one more thing");
		expect(h.requests).toHaveLength(1);
		h.gates[0].resolve(agentResult());
		const [done] = await h.manager.wait([run.runId]);
		expect(done.userMessages).toBe(0);
		expect(h.requests[1].task).toBe("one more thing");
		h.gates[1].resolve(agentResult()); await tick();
	});

	it("does not make the user wait for a free slot", async () => {
		const h = runHarness(1); const [first] = h.spawn();
		h.gates[0].resolve(agentResult()); await h.manager.wait([first.runId]);
		h.spawn();
		h.manager.send(first.runId, "still there?");
		expect(h.requests.map((r) => r.task)).toEqual(["task 0", "task 0", "still there?"]);
		h.gates.slice(1).forEach((gate) => gate.resolve(agentResult())); await tick();
	});

	it("stops a reply, refuses agents that never started, and removes saved sessions on disposal", async () => {
		const h = runHarness(1); const [first, second] = h.spawn(2);
		h.manager.cancel([second.runId]); await h.manager.wait([second.runId]);
		expect(() => h.manager.send(second.runId, "hi")).toThrow(/never started/);
		h.gates[0].resolve(agentResult()); await h.manager.wait([first.runId]);
		h.manager.send(first.runId, "hi");
		h.manager.stop(first.runId);
		expect(h.requests[1].signal.aborted).toBe(true);
		expect(() => h.manager.send(first.runId, "again")).toThrow(/stopping/);
		h.gates[1].resolve(agentResult()); await tick();
		// The fake child never read the message, so the user is told it was lost.
		expect(h.manager.view(first.runId)?.entries.map((entry) => entry.kind === "notice" && entry.text)).toEqual(["Stopped.", "Not delivered: hi"]);
		const { sessionDir } = h.requests[0].interactive;
		mkdirSync(sessionDir);
		await h.manager.dispose();
		expect(existsSync(sessionDir)).toBe(false);
	});
});

describe("interactive child execution", () => {
	const sessionDir = join(mkdtempSync(join(tmpdir(), "subagent-chat-test-")), "session");
	afterAll(() => rmSync(dirname(sessionDir), { recursive: true, force: true }));
	async function launch() {
		const spawn = spawnHarness();
		const execution = createSubagentChildExecution({ spawnProcess: spawn.spawnProcess });
		const written: any[] = [];
		const promise = execution.execute({
			agent: agent(), task: "look", cwd: "/workspace", launch: { model: "openai/test-model" },
			interactive: { sessionDir, sessionId: "s1", onEvent: vi.fn(), onSender: vi.fn() },
		});
		await vi.waitFor(() => expect(spawn.processes).toHaveLength(1));
		const process = spawn.processes[0];
		process.stdin.on("data", (chunk) => written.push(...chunk.toString().trim().split("\n").map((line: string) => JSON.parse(line))));
		const emit = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);
		return { spawn, process, promise, written, emit };
	}

	it("launches over RPC with a saved session and succeeds once settled, whatever the exit code", async () => {
		const h = await launch();
		const [, args, options] = h.spawn.spawnProcess.mock.calls[0];
		expect(args).toEqual(expect.arrayContaining(["--mode", "rpc", "--session-dir", sessionDir, "--session-id", "s1"]));
		expect(args).not.toContain("-p"); expect(args).not.toContain("--no-session"); expect(args).not.toContain("Task: look");
		expect(options.stdio[0]).toBe("pipe");
		expect(existsSync(sessionDir)).toBe(true);
		await vi.waitFor(() => expect(h.written[0]).toMatchObject({ type: "prompt", message: "Task: look" }));
		h.emit({ type: "response", id: "message-0", success: true, data: { disposition: "started" } });
		h.emit({ type: "agent_start" });
		h.emit({ type: "message_end", message: { role: "assistant", content: "Found it" } });
		h.emit({ type: "agent_settled" });
		await vi.waitFor(() => expect(h.process.stdin.writableEnded).toBe(true));
		h.process.emit("close", 143);
		expect(await h.promise).toMatchObject({ output: "Found it", exitCode: 0, progress: { status: "completed" } });
	});

	it("fails when the process exits cleanly without settling", async () => {
		const h = await launch();
		h.process.emit("close", 0);
		expect(await h.promise).toMatchObject({ exitCode: 1, progress: { status: "failed", error: expect.stringContaining("before it finished") } });
	});
});
