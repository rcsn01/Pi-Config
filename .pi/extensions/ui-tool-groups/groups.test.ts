import { describe, expect, it } from "vitest";
import { computeToolGroups, persistedStatuses, summarizeGroup, summaryText, type ToolStatus } from "./groups.ts";

const ownRow = (name: string) => name === "todo";

function assistant(...content: unknown[]): any {
	return { type: "message", message: { role: "assistant", content, stopReason: "toolUse" } };
}
const call = (id: string, name = "read") => ({ type: "toolCall", id, name, arguments: {} });
const text = (value: string) => ({ type: "text", text: value });
const result = (id: string, isError = false) => ({ type: "message", message: { role: "toolResult", toolCallId: id, isError } });
const user = { type: "message", message: { role: "user", content: "hi" } };

function groupsOf(entries: unknown[], streaming?: unknown): string[][] {
	const placements = computeToolGroups(entries, streaming, ownRow);
	const groups = new Map<string, string[]>();
	for (const [id, placement] of placements) groups.set(placement.group.id, [...(groups.get(placement.group.id) ?? []), id]);
	return [...groups.values()];
}

describe("computeToolGroups", () => {
	it("joins tool calls across assistant messages until visible text or thinking", () => {
		expect(groupsOf([
			user,
			assistant(text("Looking."), call("a"), call("b")),
			result("a"), result("b"),
			assistant({ type: "thinking", thinking: "  " }, text(" "), call("c", "bash")),
			result("c"),
			assistant({ type: "thinking", thinking: "hmm" }, call("d")),
			result("d"),
			assistant(text("Found it."), call("e")),
			result("e"),
		])).toEqual([["a", "b", "c"], ["d"], ["e"]]);
	});

	it("ends a run at user messages, summaries, displayed custom messages, and own-row tools", () => {
		expect(groupsOf([
			assistant(call("a")),
			user,
			assistant(call("b")),
			{ type: "compaction" },
			assistant(call("c")),
			{ type: "custom_message", display: true },
			assistant(call("d"), call("t", "todo"), call("e")),
			{ type: "custom", customType: "tool-output-ccr" },
			{ type: "custom_message", display: false },
			assistant(call("f")),
			{ type: "custom", customType: "auto-review-verdict" },
			assistant(call("g")),
		])).toEqual([["a"], ["b"], ["c"], ["d"], ["e", "f"], ["g"]]);
	});

	it("adds the streaming message unless it is already persisted", () => {
		const streaming = assistant(call("b", "bash")).message;
		expect(groupsOf([assistant(call("a"))], streaming)).toEqual([["a", "b"]]);
		expect(groupsOf([assistant(call("a")), { type: "message", message: streaming }], streaming)).toEqual([["a", "b"]]);
	});

	it("counts a truncated response as visible text", () => {
		const truncated = { type: "message", message: { role: "assistant", content: [call("b")], stopReason: "length" } };
		expect(groupsOf([assistant(call("a")), truncated])).toEqual([["a"], ["b"]]);
	});
});

describe("summaries", () => {
	const members = [
		{ id: "1", name: "read" },
		{ id: "2", name: "read" },
		{ id: "3", name: "bash" },
		{ id: "4", name: "grep" },
		{ id: "5", name: "advisor" },
		{ id: "6", name: "monitor_start" },
		{ id: "7", name: "monitor_start" },
	];

	it("merges tools into clauses in first-seen order", () => {
		expect(summaryText(summarizeGroup(members, () => "done"))).toBe(
			"Read 2 files, ran 1 shell command, ran 1 search, used advisor, used monitor_start 2 times",
		);
	});

	it("uses the present tense for running tools and counts failures", () => {
		const status = (id: string): ToolStatus => (id === "3" ? "running" : id === "4" ? "error" : "done");
		expect(summaryText(summarizeGroup(members.slice(0, 4), status))).toBe(
			"Read 2 files, running 1 shell command, ran 1 search… · 1 failed",
		);
	});

	it("reads persisted tool results", () => {
		expect(persistedStatuses([result("a"), result("b", true), user])).toEqual(new Map([["a", "done"], ["b", "error"]]));
	});
});
