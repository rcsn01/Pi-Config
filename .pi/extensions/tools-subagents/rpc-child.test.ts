import { describe, expect, it, vi } from "vitest";
import { createRpcChild } from "./rpc-child.ts";

function harness() {
	const sent: any[] = [];
	let send: ((text: string) => void) | undefined;
	const close = vi.fn();
	const child = createRpcChild({ write: (line) => sent.push(JSON.parse(line)), close, onSender: (next) => { send = next; } });
	const accept = (id: string, disposition: string) => child.handleEvent({ type: "response", id, command: "prompt", success: true, data: { disposition } });
	return { child, sent, close, accept, send: (text: string) => send!(text), accepting: () => send !== undefined };
}

describe("RPC subagent child", () => {
	it("sends the task and closes only after the agent settles", () => {
		const h = harness();
		h.child.start("Task: look");
		expect(h.sent).toEqual([{ id: "message-0", type: "prompt", message: "Task: look", streamingBehavior: "steer" }]);
		h.accept("message-0", "started");
		h.child.handleEvent({ type: "agent_start" });
		h.child.handleEvent({ type: "agent_end", willRetry: true });
		expect(h.close).not.toHaveBeenCalled();
		h.child.handleEvent({ type: "agent_settled" });
		expect(h.close).toHaveBeenCalledOnce();
		expect(h.child.completed).toBe(true);
		expect(h.accepting()).toBe(false);
	});

	it("stays open when a message crosses with the end of the run", () => {
		const h = harness();
		h.child.start("one");
		h.accept("message-0", "started");
		h.child.handleEvent({ type: "agent_start" });
		h.send("two");
		h.child.handleEvent({ type: "agent_settled" });
		expect(h.close).not.toHaveBeenCalled();
		// Accepted as a new run whose agent_start has not arrived yet.
		h.accept("message-1", "started");
		expect(h.close).not.toHaveBeenCalled();
		h.child.handleEvent({ type: "agent_start" });
		h.child.handleEvent({ type: "agent_settled" });
		expect(h.close).toHaveBeenCalledOnce();
	});

	it("closes and reports a rejected task", () => {
		const h = harness();
		h.child.start("one");
		h.child.handleEvent({ type: "response", id: "message-0", success: false, error: "No API key" });
		expect(h.close).toHaveBeenCalledOnce();
		expect(h.child.completed).toBe(false);
		expect(h.child.failure).toBe("No API key");
	});

	it("cancels dialogs so an extension cannot hang the child", () => {
		const h = harness();
		h.child.start("one");
		h.child.handleEvent({ type: "extension_ui_request", id: "d1", method: "confirm" });
		h.child.handleEvent({ type: "extension_ui_request", id: "n1", method: "notify" });
		expect(h.sent.slice(1)).toEqual([{ type: "extension_ui_response", id: "d1", cancelled: true }]);
	});
});
