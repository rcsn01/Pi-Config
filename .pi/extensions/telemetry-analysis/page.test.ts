import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { DASHBOARD_CLIENT_HELPERS } from "../_shared/dashboard-client.ts";
import { ANALYSIS_PAGE } from "./page.ts";
import { ANALYSIS_PAGE_CLIENT } from "./page-client.ts";
import { analyzePayload } from "./payload.ts";

const usage = (input: number, cacheRead: number, cacheWrite: number, output: number, cost: number) => ({
	input, cacheRead, cacheWrite, output, totalTokens: input + cacheRead + cacheWrite + output, cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: cost },
});

const main = { channel: "main", invocationId: "main", displayLabel: "Main agent" };
const worker = { channel: "subagent", invocationId: "worker-1", displayLabel: "worker" };

function summaryRecord(sequence: number, overrides: Record<string, unknown> = {}) {
	return {
		sequence, version: sequence, source: main, run: 1, turn: sequence, requestedAt: 1_000 * sequence, completedAt: 1_000 * sequence + 2_500,
		provider: "anthropic", api: "anthropic-messages", apiLabel: "Anthropic Messages", model: "claude-opus-5-5",
		state: "complete", correlation: "exact", fidelity: "exact-provider", bytes: 2048, stopReason: "toolUse",
		usage: usage(2, 90, 8, 40, 0.01), requestActivities: [], responseActivities: [],
		...overrides,
	};
}

const PAYLOAD = {
	model: "claude-opus-5-5",
	max_tokens: 1000,
	system: [{ type: "text", text: "You are a coding agent." }, { type: "text", text: "Rules.", cache_control: { type: "ephemeral" } }],
	tools: [
		{ name: "read", description: "Read a file", input_schema: { type: "object" } },
		{ name: "bash", description: "Run a command", input_schema: { type: "object" } },
	],
	messages: [
		{ role: "user", content: [{ type: "text", text: "<system-reminder>Skills are available.</system-reminder>\nfix the bug" }] },
		{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: { path: "a.ts" } }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] },
	],
};

function detailFor(record: ReturnType<typeof summaryRecord>) {
	return {
		...record,
		requestJson: JSON.stringify(PAYLOAD),
		...(record.state === "complete"
			? { assistantJson: JSON.stringify({ role: "assistant", content: [{ type: "text", text: "Fixed it." }], stopReason: "stop" }) }
			: {}),
		conversationPointer: "/messages",
		sharedPrefix: 2,
		cachePlacement: "estimated",
		sections: [
			{ kind: "tool", label: "tool: read", pointer: "/tools/0", estimatedTokens: 5, allocatedTokens: 5, cachedTokens: 5 },
			{ kind: "tool", label: "tool: bash", pointer: "/tools/1", estimatedTokens: 5, allocatedTokens: 5, cachedTokens: 5 },
			{ kind: "instruction", label: "system instructions", pointer: "/system", estimatedTokens: 10, allocatedTokens: 10, cachedTokens: 10 },
			{ kind: "conversation", label: "user 1", pointer: "/messages/0", estimatedTokens: 10 },
			{ kind: "conversation", label: "assistant 2", pointer: "/messages/1", estimatedTokens: 10 },
			{ kind: "conversation", label: "user 3", pointer: "/messages/2", estimatedTokens: 10 },
			{ kind: "option", label: "model", pointer: "/model", estimatedTokens: 1 },
			{ kind: "option", label: "max tokens", pointer: "/max_tokens", estimatedTokens: 1 },
		],
	};
}

interface Harness {
	window: any;
	document: Document;
	paths: string[];
	tick: () => Promise<void>;
	respond: (next: (path: string) => unknown) => void;
}

async function load(respond: (path: string) => unknown): Promise<Harness> {
	const { window, document } = parseHTML(ANALYSIS_PAGE);
	// linkedom does not reflect these from the markup; a browser starts with them.
	(document.getElementById("follow") as HTMLInputElement).checked = true;
	let interval = () => {};
	let handler = respond;
	const paths: string[] = [];
	Object.assign(window, {
		location: { hash: "#token=test", pathname: "/" },
		history: { replaceState: () => {} },
		setInterval: (callback: () => void) => { interval = callback; return 1; },
		fetch: async (path: string) => {
			paths.push(path);
			const body = handler(path);
			return { ok: true, status: body === null ? 204 : 200, json: async () => body };
		},
	});
	const script = ANALYSIS_PAGE.match(/<script>([\s\S]*)<\/script>/)?.[1];
	vm.runInContext(script!, vm.createContext(window));
	const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
	await settle();
	await settle();
	return {
		window, document, paths,
		tick: async () => { interval(); await settle(); await settle(); },
		respond: (next) => { handler = next; },
	};
}

const texts = (document: Document, selector: string) => Array.from(document.querySelectorAll(selector), (node) => node.textContent);

describe("analysis page", () => {
	it("is dependency-free and inserts captured values with textContent", () => {
		expect(ANALYSIS_PAGE).not.toMatch(/<script[^>]+src=/i);
		expect(ANALYSIS_PAGE).not.toMatch(/<link[^>]+href=/i);
		expect(ANALYSIS_PAGE).not.toMatch(/https?:\/\//i);
		expect(ANALYSIS_PAGE).toContain("textContent");
		expect(ANALYSIS_PAGE).not.toContain("innerHTML");
		expect(ANALYSIS_PAGE.indexOf(DASHBOARD_CLIENT_HELPERS)).toBeGreaterThan(-1);
		expect(ANALYSIS_PAGE.indexOf(DASHBOARD_CLIENT_HELPERS)).toBeLessThan(ANALYSIS_PAGE.indexOf(ANALYSIS_PAGE_CLIENT));
		const script = ANALYSIS_PAGE.match(/<script>([\s\S]*)<\/script>/)?.[1];
		expect(() => new Function(script!)).not.toThrow();
	});

	it("shows session totals, a request table, and follows the latest request into the detail", async () => {
		const records = [
			summaryRecord(1, { usage: usage(10, 0, 90, 5, 0.1), stopReason: "stop" }),
			summaryRecord(2),
			summaryRecord(3, { source: worker, model: "gpt-5", provider: "openai", state: "pending", usage: undefined, completedAt: undefined, stopReason: undefined }),
		];
		const { document } = await load((path) => path.startsWith("/api/summary")
			? { activatedAt: 1, epoch: 1, version: 3, complete: true, oldestSequence: 1, records }
			: detailFor(records.find((record) => `/api/records/${record.sequence}` === path)!));

		expect(document.getElementById("t-count")?.textContent).toBe("3");
		expect(document.getElementById("t-in")?.textContent).toBe("12");
		expect(document.getElementById("t-cr")?.textContent).toBe("90");
		expect(document.getElementById("t-hit")?.textContent).toBe("45%");
		expect(document.getElementById("t-cost")?.textContent).toBe("$0.1100");
		expect(document.getElementById("status")?.textContent).toContain("live · capturing since");

		const rows = Array.from(document.querySelectorAll("#rows tr"));
		expect(rows.map((row) => row.getAttribute("data-sequence"))).toEqual(["3", "2", "1"]);
		expect(Array.from(rows[0]!.querySelectorAll("td"), (cell) => cell.textContent)).toEqual([
			"3", expect.any(String), "worker", "gpt-5", "…", "…", "…", "…", "…", "…", "pending",
		]);
		expect(rows[0]!.className).toContain("sub");
		expect(Array.from(rows[1]!.querySelectorAll("td"), (cell) => cell.textContent).slice(4)).toEqual([
			"2", "90", "8", "40", "90%", "2.5", "toolUse",
		]);
		expect(rows[1]!.querySelectorAll("td")[8]!.className).toBe("hit-hi");
		expect(rows[0]!.className).toContain("selected");
		expect(document.getElementById("shown")?.textContent).toBe("3 shown");

		const detail = document.getElementById("detail")!;
		expect(detail.querySelector("h2")?.textContent).toBe("Request #3 · gpt-5");
		expect(texts(document, "details.part > summary").map((text) => text!.split(" · ")[0])).toEqual([
			"Request parameters", "System prompt", "Tools offered (2)", "Request JSON",
		]);
		expect(detail.textContent).toContain("~100% cached (estimated)");
		expect(detail.textContent).toContain("Transcript sent — 3 messages");
		expect(texts(document, ".newmark")).toEqual(["New in this request (1 messages)"]);
		const messages = Array.from(document.querySelectorAll("#detail details.msg"));
		expect(messages.map((node) => node.className)).toEqual(["msg user old", "msg assistant old", "msg user"]);
		expect(messages[0]!.querySelector(".mpreview")?.textContent).toBe("fix the bug");
		expect(messages[0]!.querySelector(".chip")?.textContent).toBe("system reminder");
		expect(messages[1]!.querySelector(".mpreview")?.textContent).toBe("→ read");
		expect(messages[2]!.querySelector(".mpreview")?.textContent).toBe("← result: file body");
		expect(detail.textContent).toContain("Waiting for the response…");

		const system = document.querySelector<HTMLDetailsElement>('details.part[data-key="system"]')!;
		system.open = true;
		system.dispatchEvent(new (system.ownerDocument.defaultView as any).Event("toggle"));
		expect(system.textContent).toContain("cache breakpoint");
		expect(system.textContent).toContain("Rules.");

		expect(texts(document, "#sources [role=tab]")).toEqual([
			"All (3)", "Main (2)", "Subagents (1)", "Advisor (0)", "Guardian (0)", "Compaction (0)",
		]);
		expect(document.querySelector("#sources [aria-selected=true]")?.id).toBe("tab-all");
		document.getElementById("tab-main")!.click();
		expect(document.querySelector("#sources [aria-selected=true]")?.id).toBe("tab-main");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(Array.from(document.querySelectorAll("#rows tr"), (row) => row.getAttribute("data-sequence"))).toEqual(["2", "1"]);
		expect(document.querySelector("#detail h2")?.textContent).toBe("Request #2 · opus-5-5");
		expect(document.querySelector('#detail details.msg[data-key="response"]')?.textContent).toContain("Fixed it.");

		(document.querySelector('#rows tr[data-sequence="1"]') as HTMLElement).click();
		expect((document.getElementById("follow") as HTMLInputElement).checked).toBe(false);
		expect(document.querySelector("#rows tr.selected")?.getAttribute("data-sequence")).toBe("1");

		document.getElementById("tab-advisor")!.click();
		expect(document.querySelectorAll("#rows tr")).toHaveLength(0);
		expect(document.getElementById("empty")?.textContent).toBe("No requests from this source.");
		expect(document.querySelector("#detail .placeholder")?.textContent).toContain("Select a request");
		expect(document.getElementById("t-count")?.textContent).toBe("3");
	});

	it("polls only for changes, drops evicted rows, and keeps open parts when a request updates", async () => {
		let summary: Record<string, unknown> = {
			activatedAt: 1, epoch: 4, version: 10, complete: true, oldestSequence: 1,
			records: [summaryRecord(1), summaryRecord(2, { state: "pending", usage: undefined, completedAt: undefined, stopReason: undefined })],
		};
		let latest = summaryRecord(2, { state: "pending", usage: undefined, completedAt: undefined, stopReason: undefined }) as ReturnType<typeof summaryRecord>;
		const harness = await load((path) => path.startsWith("/api/summary") ? summary : detailFor(latest));
		const { document, paths } = harness;
		expect(paths[0]).toBe("/api/summary");
		expect(document.querySelector("#detail")?.textContent).toContain("Waiting for the response…");

		const tools = document.querySelector<HTMLDetailsElement>('details.part[data-key="tools"]')!;
		tools.open = true;

		latest = summaryRecord(2, { version: 11 });
		summary = { activatedAt: 1, epoch: 4, version: 11, complete: false, oldestSequence: 2, records: [latest] };
		await harness.tick();
		expect(paths.filter((path) => path.startsWith("/api/summary")).at(-1)).toBe("/api/summary?since=10&epoch=4");
		expect(Array.from(document.querySelectorAll("#rows tr"), (row) => row.getAttribute("data-sequence"))).toEqual(["2"]);
		expect(document.querySelector("#detail")?.textContent).toContain("Fixed it.");
		expect(document.querySelector<HTMLDetailsElement>('details.part[data-key="tools"]')?.open).toBe(true);
		expect(document.querySelector('details.part[data-key="tools"] .pbody')?.textContent).toContain("Run a command");

		const requestsBefore = paths.length;
		Object.defineProperty(document, "hidden", { value: true, configurable: true });
		await harness.tick();
		expect(paths.length).toBe(requestsBefore);
		Object.defineProperty(document, "hidden", { value: false, configurable: true });
		summary = { activatedAt: 1, epoch: 4, version: 11, complete: false, oldestSequence: 2, records: [] };
		await harness.tick();
		expect(paths.length).toBe(requestsBefore + 1);
	});

	it("renders OpenAI Responses and Completions conversations as messages", async () => {
		const responses = {
			model: "gpt-5",
			instructions: "Be brief.",
			tools: [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object" } }],
			input: [
				{ role: "user", content: [{ type: "input_text", text: "open a.ts" }] },
				{ type: "reasoning", summary: [{ type: "summary_text", text: "plan" }] },
				{ type: "function_call", call_id: "c1", name: "read", arguments: "{\"path\":\"a.ts\"}" },
				{ type: "function_call_output", call_id: "c1", output: "body" },
			],
		};
		const completions = {
			model: "gpt-4o",
			messages: [
				{ role: "system", content: "System rules." },
				{ role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "bash", arguments: "{\"command\":\"ls\"}" } }] },
				{ role: "tool", tool_call_id: "c2", content: "a.ts" },
			],
		};
		const records = [
			summaryRecord(1, { provider: "openai", api: "openai-completions", apiLabel: "OpenAI Completions", model: "gpt-4o" }),
			summaryRecord(2, { provider: "openai", api: "openai-responses", apiLabel: "OpenAI Responses", model: "gpt-5" }),
		];
		const detail = (record: ReturnType<typeof summaryRecord>, payload: Record<string, unknown>) => ({
			...record, requestJson: JSON.stringify(payload), sections: analyzePayload(record.api, payload).sections,
			assistantJson: JSON.stringify({ role: "assistant", content: [{ type: "text", text: "Fixed it." }] }),
			conversationPointer: record.api === "openai-responses" ? "/input" : "/messages",
		});
		const { document } = await load((path) => path.startsWith("/api/summary")
			? { activatedAt: 1, epoch: 1, version: 2, complete: true, oldestSequence: 1, records }
			: path.endsWith("/2") ? detail(records[1]!, responses) : detail(records[0]!, completions));

		const rows = () => Array.from(document.querySelectorAll("#detail details.msg"), (node) => [
			node.querySelector(".rname")?.textContent, node.querySelector(".mpreview")?.textContent,
		]);
		expect(rows()).toEqual([
			["user", "open a.ts"], ["assistant", "thinking"], ["assistant", "→ read"], ["tool", "← result: body"], ["assistant", "Fixed it."],
		]);
		expect(document.querySelector('details.part[data-key="system"] > summary')?.textContent).toContain("1 block");
		expect(document.querySelector('details.part[data-key="tools"] > summary')?.textContent).toContain("Tools offered (1)");

		(document.querySelector('#rows tr[data-sequence="1"]') as HTMLElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(rows()).toEqual([["assistant", "→ bash"], ["tool", "← result: a.ts"], ["assistant", "Fixed it."]]);
		const system = document.querySelector<HTMLDetailsElement>('details.part[data-key="system"]')!;
		system.open = true;
		system.dispatchEvent(new (system.ownerDocument.defaultView as any).Event("toggle"));
		expect(system.textContent).toContain("System rules.");
	});

	it("shows capture notices and restarts from a full list after clearing", async () => {
		let summary: Record<string, unknown> = {
			activatedAt: 1, epoch: 1, version: 3, complete: true, oldestSequence: 3,
			diagnostic: "Analysis dropped its 2 oldest requests to stay within its limits.", records: [summaryRecord(3)],
		};
		const harness = await load((path) => {
			if (path === "/api/clear") return null;
			return path.startsWith("/api/summary") ? summary : detailFor(summaryRecord(3));
		});
		const { document, paths } = harness;
		expect(document.getElementById("notice")?.textContent).toContain("dropped its 2 oldest requests");
		summary = { activatedAt: 1, epoch: 2, version: 4, complete: true, records: [] };
		(document.getElementById("clear") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(paths).toContain("/api/clear");
		expect(paths.at(-1)).toBe("/api/summary");
		expect(document.querySelectorAll("#rows tr")).toHaveLength(0);
		expect(document.getElementById("notice")?.classList.contains("hidden")).toBe(true);
		expect(document.querySelector("#detail .placeholder")?.textContent).toContain("Select a request");
	});
});
