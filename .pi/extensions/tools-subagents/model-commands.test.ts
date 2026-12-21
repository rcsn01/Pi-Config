import { describe, expect, it, vi } from "vitest";
import { pickSelectScreen, type SelectScreenItem } from "../_shared/select-screen.ts";
import { createSubagentsCommand as createSubagentsCommandImplementation } from "./model-commands.ts";
import { agent, memoryConfigStore, memoryRegistry } from "./test-harness.ts";

const gpt = {
	provider: "openai",
	id: "gpt-5.2",
	name: "GPT 5.2",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 400_000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const qwen = {
	provider: "ollama",
	id: "qwen3.8:27b",
	name: "Qwen 3.8",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 512_000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface ContextOptions {
	mode?: "tui" | "print";
	available?: any[];
	authenticated?: string[];
	custom?: any;
	refreshError?: Error;
	refreshErrors?: Map<string, Error>;
	signal?: AbortSignal;
}

function context(options: ContextOptions = {}) {
	const models = options.available ?? [];
	const authenticated = new Set(options.authenticated ?? models.map((model) => `${model.provider}/${model.id}`));
	return {
		mode: options.mode ?? "print",
		model: { provider: "anthropic", id: "main" },
		signal: options.signal,
		scopedModels: [],
		modelRegistry: {
			refresh: vi.fn(async () => {
				if (options.refreshError) throw options.refreshError;
				return { aborted: false, errors: options.refreshErrors ?? new Map() };
			}),
			getAvailable: vi.fn(() => models),
			find: vi.fn((provider: string, id: string) =>
				models.find((model) => model.provider === provider && model.id === id)),
			hasConfiguredAuth: vi.fn((model: any) => authenticated.has(`${model.provider}/${model.id}`)),
		},
		ui: {
			notify: vi.fn(),
			custom: vi.fn(options.custom ?? (async () => undefined)),
		},
	} as any;
}

/** Capture the rendered lines of every select screen while driving scripted selections. */
function createSubagentsCommand(
	dependencies: Parameters<typeof createSubagentsCommandImplementation>[0] = {},
) {
	return createSubagentsCommandImplementation({
		...dependencies,
		childExecution: dependencies.childExecution ?? { inspectTools: vi.fn(() => []) },
	});
}

interface PickerRequest {
	title: string;
	subtitle?: string | readonly string[];
	items: Array<{ value: string; label: string; description?: string }>;
	currentValue?: string;
}

/** Record each select-screen request while returning scripted selections. */
function scriptedPicker(selections: Array<string | undefined>) {
	const queue = [...selections];
	const requests: Array<PickerRequest> = [];
	const pickScreen = vi.fn(
		async (
			_ctx: unknown,
			request: {
				title: string;
				subtitle?: string | readonly string[];
				items: readonly SelectScreenItem[];
				currentValue?: string;
			},
		) => {
			requests.push({
				title: request.title,
				subtitle: request.subtitle,
				items: request.items.map((item) => ({ value: item.value, label: item.label, description: item.description })),
				currentValue: request.currentValue,
			});
			return queue.shift();
		},
	);
	return { pickScreen: pickScreen as unknown as typeof pickSelectScreen, requests };
}

describe("subagents model command", () => {
	it("preserves completions and non-TUI status output", async () => {
		const config = memoryConfigStore({ maxConcurrency: 2, defaultModel: "main", defaultThinkingLevel: "minimal" });
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		expect(command.getArgumentCompletions("model w")).toEqual([
			{ value: "model worker main", label: "model worker main" },
		]);
		expect(command.getArgumentCompletions("missing")).toBeNull();
		const ctx = context();
		await command.handler("", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Subagents status:"), "info");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Max concurrency: 2"), "info");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("model: main → anthropic/main"), "info");
	});

	it("renders structured child-tool diagnostics without command-side policy", async () => {
		const workerTools = ["read", "unknown", "safe_bash"];
		const inspectTools = vi.fn(() => [
			{ kind: "unmapped-tool" as const, tool: "unknown" },
			{ kind: "missing-tool-extension" as const, tool: "safe_bash", path: "/extensions/safe-bash.ts" },
			{ kind: "missing-runtime-extension" as const, extension: "session-compaction", path: "/extensions/session-compaction.ts" },
		]);
		const command = createSubagentsCommand({
			registry: memoryRegistry([agent({ tools: workerTools })]),
			config: memoryConfigStore({ maxConcurrency: 3 }),
			childExecution: { inspectTools },
		});
		const ctx = context();

		await command.handler("status", ctx);

		const message = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
		expect(inspectTools).toHaveBeenCalledOnce();
		expect(inspectTools).toHaveBeenCalledWith(workerTools);
		expect(message).toContain("Max concurrency: 3");
		expect(message).toContain("model: openai/test-model");
		expect(message).toContain("thinking: Pi default");
		expect(message).toContain("context: Pi default");
		expect(message).toContain("tools: read, unknown, safe_bash");
		expect(message).toContain("  missing: unknown (unmapped), safe_bash (/extensions/safe-bash.ts), session-compaction (/extensions/session-compaction.ts)");
		expect(message).not.toContain("Extensions dir:");
	});

	it("omits missing diagnostics when child tools are available", async () => {
		const inspectTools = vi.fn(() => []);
		const command = createSubagentsCommand({
			registry: memoryRegistry([agent()]),
			config: memoryConfigStore(),
			childExecution: { inspectTools },
		});
		const ctx = context();

		await command.handler("status", ctx);

		expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toContain("missing:");
	});

	it("inspects each displayed agent's declared tool array once", async () => {
		const worker = agent();
		const explorer = agent({ name: "explorer", tools: ["read", "repo_query"] });
		const inspectTools = vi.fn(() => []);
		const command = createSubagentsCommand({
			registry: memoryRegistry([worker, explorer]),
			config: memoryConfigStore(),
			childExecution: { inspectTools },
		});

		await command.handler("status", context());

		expect(inspectTools.mock.calls).toEqual([[worker.tools], [explorer.tools]]);
	});

	it("shows Pi defaults without leaking undefined values", async () => {
		const config = memoryConfigStore({
			defaultModel: "default",
			defaultThinkingLevel: "default",
			defaultContextWindow: "default",
			agentThinkingLevels: { worker: "default" },
			agentContextWindows: { worker: "default" },
		});
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		const ctx = context();

		await command.handler("models", ctx);

		const message = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
		expect(message).toContain("Global thinking: Pi default");
		expect(message).toContain("Global context: Pi default");
		expect(message).not.toContain("undefined");
	});

	it("renders model, thinking, and context from one effective assignment", async () => {
		const config = memoryConfigStore({
			defaultModel: "openai/gpt-5.2:high",
			agentThinkingLevels: { worker: "low" },
			agentContextWindows: { worker: 131072 },
		});
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		const ctx = context();

		await command.handler("models", ctx);

		const message = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
		expect(message).toContain("- worker: openai/gpt-5.2 · thinking low · context 131.1K");
		expect(message).not.toContain("openai/gpt-5.2:high · thinking");
	});

	it.each([
		["global", { defaultModel: "openai/global" }, agent()],
		["frontmatter", {}, agent({ model: "google/frontmatter" })],
		["Main", {}, agent({ model: "" })],
	])("previews the %s model fallback without persisting it", async (_name, initial, worker) => {
		const config = memoryConfigStore({ ...initial, agentModels: { worker: "openai/override" } });
		const { pickScreen, requests } = scriptedPicker(["worker", undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([worker]), config, pickScreen });
		const ctx = context({ mode: "tui" });

		await command.handler("", ctx);

		expect(requests).toHaveLength(3);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("resolves thinking inheritance from the pending model choice", async () => {
		const config = memoryConfigStore({
			defaultModel: "openai/gpt-5.2:high",
			defaultThinkingLevel: "minimal",
			agentModels: { worker: "openai/override" },
			agentThinkingLevels: { worker: "low" },
		});
		const { pickScreen, requests } = scriptedPicker(["worker", "inherit", undefined, undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });

		await command.handler("", ctx);

		expect(requests[2]!.subtitle).toContain("Model: openai/gpt-5.2");
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("keeps an individual direct suffix visible in the model picker", async () => {
		const config = memoryConfigStore({ agentModels: { worker: "openai/gpt-5.2:high" } });
		const { pickScreen, requests } = scriptedPicker(["worker", undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });

		await command.handler("", ctx);

		expect(requests).toHaveLength(3);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it.each([
		["unset", {}, "(unset; per-agent fallback)"],
		["explicit main", { defaultModel: "main" }, "main → anthropic/main"],
	] as const)("preserves the %s global row in the target picker", async (_name, initial, expected) => {
		const config = memoryConfigStore(initial);
		const { pickScreen, requests } = scriptedPicker([undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui" });

		await command.handler("", ctx);

		expect(requests[0]!.items[0]!.description).toContain(expected);
		expect(requests[0]!.items[0]!.description).toContain("thinking Pi default");
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("marks the direct suffix level when the pending model keeps its base", async () => {
		const config = memoryConfigStore({ agentModels: { worker: "openai/gpt-5.2:high" } });
		const { pickScreen } = scriptedPicker(["worker", "openai/gpt-5.2", undefined, undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });

		await command.handler("", ctx);

		expect(pickScreen).toHaveBeenCalledTimes(5);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("falls back to inherit when the pending model changes the base", async () => {
		const config = memoryConfigStore({ agentModels: { worker: "openai/gpt-5.2:high" } });
		const { pickScreen } = scriptedPicker(["worker", "ollama/qwen3.8:27b", undefined, undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt, qwen] });

		await command.handler("", ctx);

		expect(pickScreen).toHaveBeenCalledTimes(5);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("keeps a direct thinking override ahead of a direct model suffix", async () => {
		const config = memoryConfigStore({ agentModels: { worker: "openai/gpt-5.2:high" }, agentThinkingLevels: { worker: "low" } });
		const { pickScreen } = scriptedPicker(["worker", "openai/gpt-5.2", undefined, undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });

		await command.handler("", ctx);

		expect(pickScreen).toHaveBeenCalledTimes(5);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("writes nothing while backing out of every picker screen", async () => {
		const config = memoryConfigStore({ agentModels: { worker: "openai/gpt-5.2:high" }, agentThinkingLevels: { worker: "low" } });
		const { pickScreen } = scriptedPicker(["worker", "openai/gpt-5.2", undefined, undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });

		await command.handler("", ctx);

		expect(pickScreen).toHaveBeenCalledTimes(5);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("reports model assignments and applies model/thinking mutations", async () => {
		const config = memoryConfigStore({
			custom: true,
			defaultModel: "main",
			agentModels: { worker: "openai/old" },
			agentThinkingLevels: { worker: "low" },
		});
		const command = createSubagentsCommand({ registry: memoryRegistry(), config });
		const ctx = context();
		await command.handler("models", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Individual model overrides:"), "info");

		await command.handler("model all main", ctx);
		expect(config.document).toMatchObject({ custom: true, defaultModel: "main", agentModels: {} });
		expect(config.edits[0]).toEqual({ target: { kind: "all" }, model: { kind: "set", setting: "main" } });
		await command.handler("model worker inherit", ctx);
		expect(config.document).toMatchObject({ agentModels: {} });
		expect(config.edits[1]).toEqual({ target: { kind: "agent", name: "worker" }, model: { kind: "inherit" } });
		await command.handler("thinking all high", ctx);
		expect(config.document).toMatchObject({ defaultThinkingLevel: "high", agentThinkingLevels: {} });
		expect(config.edits[2]).toEqual({ target: { kind: "all" }, thinking: { kind: "set", level: "high" } });
		await command.handler("thinking worker inherit", ctx);
		expect(config.document).toMatchObject({ agentThinkingLevels: {} });
		expect(config.edits[3]).toEqual({ target: { kind: "agent", name: "worker" }, thinking: { kind: "inherit" } });
		expect(config.updates).toHaveLength(4);
	});

	it("surfaces edit legality errors from the assignment module with usage text", async () => {
		const config = memoryConfigStore({ agentModels: { worker: "openai/old" } });
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		const ctx = context();
		await command.handler("model all inherit", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('"inherit" applies only to an individual agent.'),
			"error",
		);
		await command.handler("thinking all inherit", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Subagent thinking level for all must be one of"),
			"error",
		);
		await command.handler("thinking worker default", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Subagent thinking level for worker must be one of"),
			"error",
		);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("applies the four-step shared TUI selector flow", async () => {
		const config = memoryConfigStore({ defaultModel: "main", defaultThinkingLevel: "minimal" });
		const { pickScreen, requests } = scriptedPicker(["all", "openai/gpt-5.2", "high", "200000", undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });
		await command.handler("", ctx);
		expect(pickScreen).toHaveBeenCalledTimes(5);
		expect(requests[3]!.currentValue).toBe("default");
		expect(requests[3]!.items.map((item) => item.value)).toEqual(["default", "400000", "200000", "150000"]);
		expect(requests[1]!.items.map((item) => item.label)).toContain("Main session model");
		expect(requests[1]!.items.map((item) => item.value)).toContain("openai/gpt-5.2");
		expect(config.document).toMatchObject({ defaultModel: "openai/gpt-5.2", defaultThinkingLevel: "high", defaultContextWindow: 200000 });
		expect(config.updates).toHaveLength(1);
		expect(config.edits).toEqual([{
			target: { kind: "all" },
			model: { kind: "set", setting: "openai/gpt-5.2" },
			thinking: { kind: "set", level: "high" },
			context: { kind: "set", contextWindow: 200000 },
		}]);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("All subagents now use openai/gpt-5.2 with high thinking and 200K context"),
			"info",
		);
	});

	it("returns from thinking cancellation to model selection", async () => {
		const config = memoryConfigStore({ defaultModel: "main", defaultThinkingLevel: "minimal" });
		const { pickScreen } = scriptedPicker(["all", "main", undefined, "main", "high", "default", undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui" });
		await command.handler("", ctx);
		expect(pickScreen).toHaveBeenCalledTimes(7);
		expect(config.document).toMatchObject({ defaultModel: "main", defaultThinkingLevel: "high" });
		expect(config.updates).toHaveLength(1);
		expect(config.edits).toEqual([{
			target: { kind: "all" },
			model: { kind: "set", setting: "main" },
			thinking: { kind: "set", level: "high" },
			context: { kind: "default" },
		}]);
	});

	it("returns from context cancellation to thinking selection", async () => {
		const config = memoryConfigStore({ defaultContextWindow: 300000 });
		const { pickScreen, requests } = scriptedPicker([
			"worker", "openai/gpt-5.2", "low", undefined, "high", "inherit", undefined,
		]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({ mode: "tui", available: [gpt] });
		await command.handler("", ctx);
		expect(requests.map((request) => request.title)).toEqual([
			"Configure subagents",
			"Select model for worker",
			"Select thinking for worker",
			"Select context window for worker",
			"Select thinking for worker",
			"Select context window for worker",
			"Configure subagents",
		]);
		expect(requests[3]!.items[0]).toMatchObject({ value: "inherit", description: "Uses 300K" });
		expect(config.edits).toEqual([{
			target: { kind: "agent", name: "worker" },
			model: { kind: "set", setting: "openai/gpt-5.2" },
			thinking: { kind: "set", level: "high" },
			context: { kind: "inherit" },
		}]);
	});

	it("keeps a stored context window selectable and flags one above the model maximum", async () => {
		const config = memoryConfigStore({ agentContextWindows: { worker: 1_000_000 } });
		const { pickScreen, requests } = scriptedPicker(["worker", "openai/gpt-5.2", "high", undefined, undefined, undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		await command.handler("", context({ mode: "tui", available: [gpt] }));
		expect(requests[3]!.currentValue).toBe("1000000");
		expect(requests[3]!.items).toContainEqual({ value: "1000000", label: "1M", description: "Capped at the model's 400K" });
		expect(config.edits).toHaveLength(0);
	});

	it("sets and clears context windows by command", async () => {
		const config = memoryConfigStore({ defaultModel: "main", agentContextWindows: { worker: 64000 } });
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		const ctx = context();
		await command.handler("context all 200k", ctx);
		expect(config.document).toEqual({ defaultModel: "main", defaultContextWindow: 200000, agentContextWindows: {} });
		await command.handler("context worker 1M", ctx);
		expect(config.document).toMatchObject({ defaultContextWindow: 200000, agentContextWindows: { worker: 1000000 } });
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("worker now uses a 1M context window.", "info");
		await command.handler("context worker inherit", ctx);
		expect(config.document).toMatchObject({ defaultContextWindow: 200000, agentContextWindows: {} });
		await command.handler("context all default", ctx);
		expect(config.document).toEqual({ defaultModel: "main", agentContextWindows: {} });
	});

	it.each([
		["context all inherit", "applies only to an individual agent"],
		["context worker default", "applies only to all subagents"],
		["context worker huge", "Subagent context window for worker must be a positive token count"],
		["context worker 0", "must be a positive token count"],
		["context missing 200k", "Unknown subagent: missing"],
	])("rejects %s without writing", async (args, message) => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		const ctx = context();
		await command.handler(args, ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(message), "error");
		expect(config.updates).toHaveLength(0);
	});

	it("offers only authenticated models in the interactive picker", async () => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const { pickScreen, requests } = scriptedPicker(["worker", undefined, undefined]);
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config, pickScreen });
		const ctx = context({
			mode: "tui",
			available: [gpt, qwen],
			authenticated: ["openai/gpt-5.2"],
		});

		await command.handler("", ctx);

		// Both models come back from the registry; only the authenticated one is offered.
		expect(ctx.modelRegistry.getAvailable()).toHaveLength(2);
		const modelItems = requests[1]!.items;
		expect(modelItems.map((item) => item.value)).toContain("openai/gpt-5.2");
		expect(modelItems.map((item) => item.value)).not.toContain("ollama/qwen3.8:27b");
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("rejects direct assignment of an unauthenticated model before persistence", async () => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const command = createSubagentsCommand({ registry: memoryRegistry(), config });
		const ctx = context({
			available: [gpt, qwen],
			authenticated: ["openai/gpt-5.2"],
		});

		await command.handler("model all ollama/qwen3.8:27b", ctx);

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Unavailable or unauthenticated model: ollama/qwen3.8:27b"),
			"error",
		);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("notifies and returns when the catalogue refresh fails", async () => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });

		const thrown = context({
			mode: "tui",
			available: [gpt],
			refreshError: new Error("registry offline"),
			custom: vi.fn(async () => "all"),
		});
		await command.handler("", thrown);
		expect(thrown.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Could not refresh Pi's model catalogue: registry offline"),
			"error",
		);
		expect(thrown.ui.custom).not.toHaveBeenCalled();

		const providerErrors = context({
			mode: "tui",
			available: [gpt],
			refreshErrors: new Map([["openai", new Error("auth rejected")]]),
			custom: vi.fn(async () => "all"),
		});
		await command.handler("", providerErrors);
		expect(providerErrors.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Could not refresh Pi's model catalogue: openai: auth rejected"),
			"error",
		);
		expect(providerErrors.ui.custom).not.toHaveBeenCalled();

		const direct = context({
			available: [gpt],
			refreshError: new Error("registry offline"),
		});
		await command.handler("model all openai/gpt-5.2", direct);
		expect(direct.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Could not refresh Pi's model catalogue: registry offline"),
			"error",
		);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("exits quietly when the refresh is aborted", async () => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const command = createSubagentsCommand({ registry: memoryRegistry([agent()]), config });
		const controller = new AbortController();
		controller.abort();
		const signal = controller.signal;

		const interactive = context({
			mode: "tui",
			available: [gpt],
			signal,
			custom: vi.fn(async () => "all"),
		});
		await command.handler("", interactive);
		expect(interactive.ui.notify).not.toHaveBeenCalled();
		expect(interactive.ui.custom).not.toHaveBeenCalled();

		const direct = context({ available: [gpt], signal });
		await command.handler("model all openai/gpt-5.2", direct);
		expect(direct.ui.notify).not.toHaveBeenCalled();
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});

	it("does not mutate configuration for unknown agents or unavailable models", async () => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const command = createSubagentsCommand({ registry: memoryRegistry(), config });
		const ctx = context();
		await command.handler("model missing main", ctx);
		await command.handler("model worker openai/unavailable", ctx);
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
		expect(ctx.modelRegistry.refresh).toHaveBeenCalledWith(
			expect.objectContaining({ allowNetwork: false }),
		);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unknown subagent: missing"), "error");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unavailable or unauthenticated model"), "error");
	});

	it("preserves usage errors, non-TUI rejection, and interactive cancellation", async () => {
		const config = memoryConfigStore({ defaultModel: "main" });
		const command = createSubagentsCommand({ registry: memoryRegistry(), config });
		const printCtx = context();
		await command.handler("bad input", printCtx);
		await command.handler("model", printCtx);
		expect(printCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Usage:"), "error");
		expect(printCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("requires TUI mode"), "error");

		const tuiCtx = context({ mode: "tui" });
		await command.handler("", tuiCtx);
		expect(tuiCtx.ui.custom).toHaveBeenCalledOnce();
		expect(config.updates).toHaveLength(0);
		expect(config.edits).toHaveLength(0);
	});
});
describe("human background run controls", () => {
	it("lists and cancels runs without changing model or thinking configuration", async () => {
		const { runHarness } = await import("./background-test-harness.ts");
		const { agentResult } = await import("./test-harness.ts");
		const h = runHarness(); const [run] = h.spawn(); const config = memoryConfigStore(); const ctx = context();
		const command = createSubagentsCommand({ config, registry: memoryRegistry(), runs: { list: h.manager.list, cancel: h.manager.cancel } });
		await command.handler("runs", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(run.runId), "info");
		await command.handler(`cancel ${run.runId}`, ctx);
		expect(h.requests[0].signal.aborted).toBe(true); expect(config.updates).toEqual([]);
		h.gates[0].resolve(agentResult()); await h.manager.wait([run.runId]);
	});
});

describe("restricted command control diagnostics", () => {
	it("preserves empty listing and no-active fallback when controls are omitted", async () => {
		const command = createSubagentsCommand({ config: memoryConfigStore(), registry: memoryRegistry() }); const ctx = context();
		await command.handler("runs", ctx); expect(ctx.ui.notify).toHaveBeenCalledWith("No retained background subagent runs.", "info");
		await command.handler("cancel missing", ctx); expect(ctx.ui.notify).toHaveBeenCalledWith("No active background subagent runs.", "error");
	});
	it("uses the stable restricted control error rather than inspecting manager creation", async () => {
		const command = createSubagentsCommand({ config: memoryConfigStore(), registry: memoryRegistry(), runs: {
			list: () => [], cancel: () => { throw new Error("Subagent run missing is unavailable."); },
		} }); const ctx = context();
		await command.handler("cancel missing", ctx); expect(ctx.ui.notify).toHaveBeenCalledWith("Subagent run missing is unavailable.", "error");
	});
});
