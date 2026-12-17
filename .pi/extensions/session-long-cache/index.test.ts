import { afterEach, describe, expect, it, vi } from "vitest";
import { mainAgentCacheRetention, setMainAgentLongCache } from "../_shared/prompt-cache.ts";
import sessionLongCache from "./index.ts";

const anthropic = {
	provider: "anthropic",
	id: "claude-opus-5-5",
	api: "anthropic-messages",
	promptCache: { short: 300, long: 3600 },
};
const openai = { provider: "openai", id: "gpt-5.6", api: "openai-responses", promptCache: { short: 300, long: 1800 } };

const payload = {
	model: "claude-opus-5-5",
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
};

function load() {
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	const pi: any = {
		on: (event: string, handler: (event: any, ctx: any) => unknown) => handlers.set(event, handler),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
	};
	sessionLongCache(pi);
	const fire = (event: string, model: unknown, data: Record<string, unknown> = {}) =>
		handlers.get(event)?.({ type: event, ...data }, { model });
	return { pi, handlers, fire };
}

afterEach(() => setMainAgentLongCache(false));

describe("session-long-cache", () => {
	it("asks for the 1-hour cache on the main agent's Anthropic requests", () => {
		const { fire } = load();
		const rewritten: any = fire("before_provider_request", anthropic, { payload });

		expect(rewritten.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(rewritten.messages[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(payload.system[0]!.cache_control).toEqual({ type: "ephemeral" });
	});

	it("leaves other providers and models without a long tier alone", () => {
		const { fire } = load();
		expect(fire("before_provider_request", openai, { payload })).toBeUndefined();
		expect(fire("before_provider_request", { ...anthropic, promptCache: { short: 300 } }, { payload })).toBeUndefined();
		expect(fire(
			"before_provider_request",
			{ ...anthropic, compat: { supportsLongCacheRetention: false } },
			{ payload },
		)).toBeUndefined();
		expect(fire("before_provider_request", undefined, { payload })).toBeUndefined();
	});

	it("stops pi's 5-minute cache warming only for upgraded models", () => {
		const { fire } = load();
		const decision = { action: "warm", warmCost: 0.02, missCost: 1, continuationProbability: 0.15 };
		expect(fire("cache_warming_decision", anthropic, decision)).toEqual({ action: "stop" });
		expect(fire("cache_warming_decision", openai, decision)).toBeUndefined();
	});

	it("marks the main agent as long-cached while loaded", () => {
		expect(mainAgentCacheRetention(anthropic, {})).toBe("short");
		const { fire } = load();
		expect(mainAgentCacheRetention(anthropic, {})).toBe("long");
		expect(mainAgentCacheRetention(openai, {})).toBe("short");

		fire("session_shutdown", anthropic);
		expect(mainAgentCacheRetention(anthropic, {})).toBe("short");
		fire("session_start", anthropic);
		expect(mainAgentCacheRetention(anthropic, {})).toBe("long");
	});

	it("registers no tools, so subagent children never load it", () => {
		// Subagents start with --no-extensions and load only the extensions that
		// own their tools; the Guardian's session loads no extensions at all.
		const { pi } = load();
		expect(pi.registerTool).not.toHaveBeenCalled();
		expect(pi.registerCommand).not.toHaveBeenCalled();
	});
});
