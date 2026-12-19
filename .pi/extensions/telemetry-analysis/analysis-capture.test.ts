import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { createAnalysisCapture } from "./analysis-capture.ts";

const assistant = (overrides: Record<string, unknown> = {}) => ({
	role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop",
	usage: { input: 5, cacheRead: 4, cacheWrite: 1, output: 3, reasoning: 2, totalTokens: 13, cost: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4, total: 10 } },
	...overrides,
});

describe("analysis capture", () => {
	it("captures requests from standard providers", () => {
		const capture = createAnalysisCapture({ now: () => 100 });
		for (const [provider, api] of [
			["ollama", "openai-completions"],
			["ollama-cloud", "openai-completions"],
			["github-copilot", "anthropic-messages"],
			["openrouter", "openai-completions"],
		] as const) {
			capture.observe({ type: "request", provider, api, model: "test", payload: { messages: [] } });
		}
		expect(capture.getSummary().records.map((record) => record.provider)).toEqual([
			"ollama", "ollama-cloud", "github-copilot", "openrouter",
		]);
	});

	it("separates provider request and response activities", () => {
		const capture = createAnalysisCapture({ now: () => 100 });
		capture.observe({ type: "agent_start" });
		capture.observe({ type: "activity", activity: { kind: "user-input" } });
		capture.observe({ type: "turn_start", turnIndex: 0 });
		capture.observe({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { input: "hello" } });
		capture.observe({ type: "assistant", message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "plan" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
				{ type: "text", text: "I will inspect that file." },
			],
		} });
		capture.observe({ type: "activity", activity: { kind: "tool-result", toolCallId: "call-1", toolName: "read" } });
		capture.observe({ type: "turn_start", turnIndex: 1 });
		capture.observe({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { input: "tool result" } });
		capture.observe({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { input: "tool result", retry: true } });

		const first = capture.getRecord(1)!;
		expect(first.requestActivities).toEqual([{ kind: "user-input", count: 1 }]);
		expect(first.responseActivities).toEqual([
			{ kind: "thinking", count: 1 },
			{ kind: "tool-call-request", count: 1, labels: ["read"] },
			{ kind: "output", count: 1 },
		]);
		expect(capture.getSummary().records[0]!.responseActivities).toEqual(first.responseActivities);
		expect(capture.getRecord(2)!.requestActivities).toEqual([{ kind: "tool-result", count: 1, labels: ["read"] }]);
		expect(capture.getRecord(2)!.responseActivities).toEqual([]);
		expect(capture.getRecord(3)!.requestActivities).toEqual([{ kind: "tool-result", count: 1, labels: ["read"] }]);
	});

	it("carries request activities onto provider retries in the same turn", () => {
		const capture = createAnalysisCapture();
		capture.observe({ type: "agent_start" });
		capture.observe({ type: "activity", activity: { kind: "user-input" } });
		capture.observe({ type: "turn_start", turnIndex: 0 });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { attempt: 1 } });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { attempt: 2 } });

		expect(capture.getRecord(1)!.requestActivities).toEqual([{ kind: "user-input", count: 1 }]);
		expect(capture.getRecord(2)!.requestActivities).toEqual([{ kind: "user-input", count: 1 }]);
	});

	it("correlates status and output and estimates known prefix-cache placement", () => {
		const capture = createAnalysisCapture({ now: () => 100 });
		capture.observe({ type: "agent_start" });
		capture.observe({ type: "turn_start", turnIndex: 2 });
		capture.observe({ type: "request", provider: "github-copilot", api: "openai-responses", model: "gpt", payload: { instructions: "secret", input: [{ role: "user", content: "hi" }] } });
		capture.observe({ type: "response", status: 200 });
		capture.observe({ type: "assistant", message: assistant({ raw: { untouched: true } }) });
		const record = capture.getRecord(1)!;
		expect(record).toMatchObject({ run: 1, turn: 2, status: 200, state: "complete", correlation: "exact", apiLabel: "OpenAI Responses", cachePlacement: "estimated" });
		expect(record.requestJson).toContain("secret");
		expect(record.assistantJson).toContain('"untouched":true');
		expect(record.sections.reduce((sum, row) => sum + (row.cachedTokens ?? 0), 0)).toBe(4);
		expect(capture.getSummary().records[0]!.usage).toMatchObject({ input: 5, cacheRead: 4, cacheWrite: 1, output: 3 });
	});

	it("keeps normalized usage without estimating cache placement for unknown APIs", () => {
		const capture = createAnalysisCapture();
		capture.observe({ type: "request", provider: "custom", api: "custom-api", model: "test", payload: { contents: ["hi"] } });
		capture.observe({ type: "assistant", message: assistant() });
		const record = capture.getRecord(1)!;
		expect(record.usage).toMatchObject({ input: 5, cacheRead: 4 });
		expect(record.cachePlacement).toBeUndefined();
		expect(record.sections).toHaveLength(1);
		expect(record.sections[0]!.allocatedTokens).toBeUndefined();
	});

	it("marks multi-request correlations ambiguous instead of silently claiming certainty", () => {
		const capture = createAnalysisCapture();
		capture.observe({ type: "agent_start" });
		capture.observe({ type: "turn_start", turnIndex: 0 });
		for (const n of [1, 2]) capture.observe({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { n } });
		capture.observe({ type: "response", status: 503 });
		capture.observe({ type: "assistant", message: assistant({ errorMessage: "failed", stopReason: "error" }) });
		expect(capture.getRecord(1)!.correlation).toBe("ambiguous");
		expect(capture.getRecord(2)!.diagnostic).toContain("candidates");
		expect(capture.getRecord(1)!.statusEvidence).toEqual([503]);
		expect(capture.getRecord(2)!.status).toBeUndefined();
		expect(capture.getRecord(2)!.assistantJson).toContain("failed");
		expect(capture.getRecord(1)!.state).toBe("pending");
	});

	it("tracks run, turn, and pending correlation independently for concurrent sources", () => {
		const capture = createAnalysisCapture();
		const worker = { channel: "subagent", invocationId: "worker-1", displayLabel: "worker" } as const;
		const explorer = { channel: "subagent", invocationId: "explorer-1", displayLabel: "explorer" } as const;
		for (const source of [worker, explorer]) {
			capture.observe({ type: "agent_start", source });
			if (source === worker) capture.observe({ type: "activity", source, activity: { kind: "user-input" } });
			capture.observe({ type: "turn_start", source, turnIndex: 0 });
			capture.observe({ type: "request", source, provider: "openai", api: "openai-responses", model: "gpt", payload: { source: source.displayLabel } });
		}
		capture.observe({ type: "response", source: explorer, status: 202 });
		capture.observe({ type: "assistant", source: explorer, message: assistant({ content: "explorer output" }) });
		capture.observe({ type: "response", source: worker, status: 201 });
		capture.observe({ type: "assistant", source: worker, message: assistant({ content: "worker output" }) });
		expect(capture.getRecord(1)).toMatchObject({ source: worker, run: 1, turn: 0, status: 201, correlation: "exact", requestActivities: [{ kind: "user-input", count: 1 }] });
		expect(capture.getRecord(2)).toMatchObject({ source: explorer, run: 1, turn: 0, status: 202, correlation: "exact", requestActivities: [] });
		expect(capture.getRecord(1)!.assistantJson).toContain("worker output");
		expect(capture.getRecord(2)!.assistantJson).toContain("explorer output");
	});

	it("stores compaction preparation and completion as Pi-level records", () => {
		const capture = createAnalysisCapture();
		const source = { channel: "compaction", invocationId: "compact-1", displayLabel: "Compaction" } as const;
		capture.observe({ type: "request", source, provider: "pi", api: "pi-compaction", model: "openai/gpt", fidelity: "pi-preparation", payload: {
			instructions: "focus on tests", previousSummary: "old", messagesToSummarize: [{ role: "user", content: "one" }],
			turnPrefixMessages: [{ role: "assistant", content: "two" }], options: { reason: "manual", settings: { keepRecentTokens: 20_000 } },
		} });
		capture.observe({ type: "assistant", source, message: { role: "assistant", summary: "saved", usage: assistant().usage } });
		const record = capture.getRecord(1)!;
		expect(record).toMatchObject({ fidelity: "pi-preparation", apiLabel: "Pi Compaction Preparation", state: "complete", source });
		expect(record.sections.map((section) => section.label)).toEqual([
			"compaction instructions", "previous summary", "summarized messages", "retained turn prefix", "compaction options",
		]);
		expect(record.assistantJson).toContain('"summary":"saved"');
		expect(record.usage).toMatchObject({ input: 5, output: 3 });
	});

	it("keeps the exact request JSON without truncation or redaction", () => {
		const capture = createAnalysisCapture();
		const secret = "sk-synthetic-" + "x".repeat(1000);
		const payload = { model: "m", system: [{ type: "text", text: "rules" }], messages: [{ role: "user", content: secret }], skipped: undefined, list: [undefined, 1] };
		capture.observe({ type: "request", provider: "anthropic", api: "anthropic-messages", model: "m", payload });
		expect(capture.getRecord(1)!.requestJson).toBe(JSON.stringify(payload));
		expect(capture.getRecord(1)!.requestJson).toContain(secret);
	});

	it("stores repeated payload parts once and reports the shared conversation prefix", () => {
		const capture = createAnalysisCapture();
		const tools = [{ name: "read", description: "d".repeat(4000) }];
		const messages: unknown[] = [{ role: "user", content: "u".repeat(4000) }];
		const request = () => capture.observe({ type: "request", provider: "anthropic", api: "anthropic-messages", model: "m", payload: { tools, messages: [...messages] } });
		request();
		const first = capture.getSummary().retainedBytes;
		messages.push({ role: "assistant", content: "a".repeat(4000) });
		request();
		const growth = capture.getSummary().retainedBytes - first;
		expect(growth).toBeGreaterThan(4000);
		expect(growth).toBeLessThan(6000);
		expect(capture.getRecord(2)!.requestJson).toBe(JSON.stringify({ tools, messages }));
		expect(capture.getRecord(2)).toMatchObject({ conversationPointer: "/messages", sharedPrefix: 1 });
		expect(capture.getRecord(1)!.sharedPrefix).toBeUndefined();
	});

	it("does not compare the conversation prefix across sources", () => {
		const capture = createAnalysisCapture();
		const worker = { channel: "subagent", invocationId: "worker-1", displayLabel: "worker" } as const;
		const payload = { messages: [{ role: "user", content: "same" }] };
		capture.observe({ type: "request", provider: "openai", api: "openai-completions", model: "m", payload });
		capture.observe({ type: "request", source: worker, provider: "openai", api: "openai-completions", model: "m", payload });
		expect(capture.getRecord(2)!.sharedPrefix).toBeUndefined();
	});

	it("evicts the oldest records at the record cap and keeps capturing", () => {
		const notifications: string[] = [];
		const capture = createAnalysisCapture({ maxRecords: 2, notify: (message) => notifications.push(message) });
		for (const n of [1, 2, 3, 4]) capture.observe({ type: "request", provider: "openai", api: "x", model: "m", payload: { n } });
		const summary = capture.getSummary();
		expect(summary.records.map((record) => record.sequence)).toEqual([3, 4]);
		expect(summary).toMatchObject({ evicted: 2, oldestSequence: 3 });
		expect(summary.diagnostic).toContain("dropped its 2 oldest requests");
		expect(notifications).toHaveLength(1);
		expect(capture.getRecord(1)).toBeUndefined();
	});

	it("evicts the oldest records at the byte limit and frees their unshared parts", () => {
		const capture = createAnalysisCapture({ maxTotalBytes: 12_000 });
		for (const n of [1, 2, 3]) {
			capture.observe({ type: "request", provider: "openai", api: "x", model: "m", payload: { input: String(n).repeat(4000) } });
		}
		const summary = capture.getSummary();
		expect(summary.retainedBytes).toBeLessThanOrEqual(12_000);
		expect(summary.records.at(-1)!.sequence).toBe(3);
		expect(summary.evicted).toBeGreaterThan(0);
		capture.clear();
		expect(capture.getSummary()).toMatchObject({ retainedBytes: 0, evicted: 0, records: [] });
	});

	it("skips a request over the per-request limit and keeps capturing", () => {
		const capture = createAnalysisCapture({ maxRecordBytes: 1000 });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "m", payload: { input: "x".repeat(5000) } });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "m", payload: { input: "small" } });
		const summary = capture.getSummary();
		expect(summary.records.map((record) => record.sequence)).toEqual([2]);
		expect(summary.diagnostic).toContain("Request 1 was not captured");
		expect(summary.retainedBytes).toBeLessThan(2000);
	});

	it("keeps the request when its response exceeds the per-request limit", () => {
		const capture = createAnalysisCapture({ maxRecordBytes: 1200 });
		capture.observe({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { input: "small" } });
		capture.observe({ type: "assistant", message: assistant({ content: [{ type: "text", text: "x".repeat(5000) }] }) });
		const record = capture.getRecord(1)!;
		expect(record).toMatchObject({ state: "complete", usage: { input: 5 } });
		expect(record.assistantJson).toBeUndefined();
		expect(record.diagnostic).toContain("was not kept");
	});

	it("skips a request whose serialization fails and keeps capturing", () => {
		const capture = createAnalysisCapture();
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: circular });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { messages: [{ role: "user", content: "ok" }, circular] } });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { input: "ok" } });
		const summary = capture.getSummary();
		expect(summary.records.map((record) => record.sequence)).toEqual([3]);
		expect(summary.diagnostic).toContain("JSON serialization failed");
		// Only the distinct part `"ok"` and one record allowance stay retained; nothing leaks from the failures.
		expect(summary.retainedBytes).toBe(Buffer.byteLength('"ok"') + 1024);
	});

	it("leaves the request pending and ambiguous when assistant serialization fails", () => {
		const capture = createAnalysisCapture();
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: {} });
		const circularAssistant = assistant() as ReturnType<typeof assistant> & { self?: unknown };
		circularAssistant.self = circularAssistant;
		capture.observe({ type: "assistant", message: circularAssistant });
		expect(capture.getRecord(1)).toMatchObject({ state: "pending", correlation: "ambiguous" });
		expect(capture.getRecord(1)!.diagnostic).toContain("JSON serialization failed");
	});

	it("returns only records changed since a version, and the full list after a clear", () => {
		const capture = createAnalysisCapture();
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { n: 1 } });
		capture.observe({ type: "assistant", message: assistant() });
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { n: 2 } });
		const full = capture.getSummary();
		expect(full.complete).toBe(true);
		expect(capture.getSummary({ since: full.version, epoch: full.epoch })).toMatchObject({ complete: false, records: [] });

		capture.observe({ type: "response", status: 200 });
		const changed = capture.getSummary({ since: full.version, epoch: full.epoch });
		expect(changed.records.map((record) => [record.sequence, record.status])).toEqual([[2, 200]]);

		capture.clear();
		capture.observe({ type: "request", provider: "openai", api: "x", model: "gpt", payload: { n: 3 } });
		const afterClear = capture.getSummary({ since: changed.version, epoch: full.epoch });
		expect(afterClear.complete).toBe(true);
		expect(afterClear.epoch).not.toBe(full.epoch);
		expect(afterClear.records.map((record) => record.sequence)).toEqual([3]);
	});

	it("ignores unmatched response and assistant events", () => {
		const capture = createAnalysisCapture();
		const before = capture.getSummary();
		capture.observe({ type: "response", status: 204 });
		capture.observe({ type: "assistant", message: assistant() });
		expect(capture.getSummary()).toEqual(before);
	});

	it("projects summaries without payloads and counts bytes without re-serializing records", () => {
		const capture = createAnalysisCapture();
		capture.observe({ type: "request", provider: "openai", api: "openai-responses", model: "gpt", payload: { input: "hello" } });
		const pending = capture.getRecord(1)!;
		expect(pending.bytes).toBe(Buffer.byteLength(pending.requestJson));
		// Retained bytes count the stored part `"hello"` once plus a record allowance; keys and braces are rebuilt.
		expect(capture.getSummary().retainedBytes).toBe(Buffer.byteLength('"hello"') + 1024);
		const summaryRecord = capture.getSummary().records[0]!;
		expect(summaryRecord).not.toHaveProperty("requestJson");
		expect(summaryRecord).not.toHaveProperty("assistantJson");
		expect(summaryRecord).not.toHaveProperty("sections");
		expect(summaryRecord).toHaveProperty("fidelity", "exact-provider");

		capture.observe({ type: "response", status: 200 });
		capture.observe({ type: "assistant", message: assistant() });
		const complete = capture.getRecord(1)!;
		expect(complete.bytes).toBe(Buffer.byteLength(complete.requestJson) + Buffer.byteLength(complete.assistantJson!));
		expect(capture.getSummary().retainedBytes).toBe(Buffer.byteLength('"hello"') + Buffer.byteLength(complete.assistantJson!) + 1024);
		expect(capture.getSummary().records[0]!.stopReason).toBe("stop");
		capture.clear();
		expect(capture.getSummary().retainedBytes).toBe(0);
	});
});
