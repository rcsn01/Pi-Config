import { describe, expect, it } from "vitest";
import { createSubagentConversation } from "./conversation.ts";

const user = (text: string) => ({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });

describe("subagent conversation", () => {
	it("streams text, then keeps the final message, tools and errors in order", () => {
		const c = createSubagentConversation();
		c.apply(user("Task: look around"));
		c.apply({ type: "message_start", message: { role: "assistant" } });
		c.apply(delta("Hel")); c.apply(delta("lo"));
		expect(c.entries().at(-1)).toEqual({ kind: "assistant", text: "Hello" });
		c.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello." }] } });
		c.apply({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } });
		c.apply({ type: "tool_execution_end", toolCallId: "t1", isError: false, result: { content: [{ type: "text", text: "body\n" }] } });
		c.apply({ type: "message_end", message: { role: "assistant", content: [], errorMessage: "overloaded" } });
		expect(c.entries()).toEqual([
			{ kind: "user", text: "look around" },
			{ kind: "assistant", text: "Hello." },
			{ kind: "tool", id: "t1", tool: "read", args: "a.ts", state: "success", output: "body" },
			{ kind: "notice", text: "overloaded", tone: "error" },
		]);
	});

	it("moves a queued message into the transcript when read, and reports lost ones", () => {
		const c = createSubagentConversation();
		c.enqueue("read me"); c.enqueue("lost"); c.enqueue("kept");
		c.apply(user("read me"));
		expect(c.queued()).toEqual(["lost", "kept"]);
		c.settle(["kept"]);
		expect(c.queued()).toEqual(["kept"]);
		expect(c.entries().at(-1)).toEqual({ kind: "notice", text: "Not delivered: lost", tone: "error" });
	});
});
