import { afterEach, describe, expect, it } from "vitest";
import {
	mainAgentCacheExpiry,
	mainAgentCacheRetention,
	promptCacheTtlMs,
	setMainAgentLongCache,
	supportsLongCacheUpgrade,
} from "./prompt-cache.ts";

const model = {
	provider: "anthropic",
	id: "claude-opus-5-5",
	api: "anthropic-messages",
	promptCache: { short: 300, long: 3600 },
};

function assistant(timestamp: number, usage: Record<string, number>, id = model.id): any {
	return { type: "message", message: { role: "assistant", provider: model.provider, model: id, timestamp, usage } };
}

afterEach(() => setMainAgentLongCache(false));

describe("supportsLongCacheUpgrade", () => {
	it("accepts Anthropic Messages models with a long tier", () => {
		expect(supportsLongCacheUpgrade(model)).toBe(true);
	});

	it("rejects other APIs, missing long tiers and opted-out compat", () => {
		expect(supportsLongCacheUpgrade({ ...model, api: "openai-responses" })).toBe(false);
		expect(supportsLongCacheUpgrade({ ...model, api: "bedrock-converse-stream" })).toBe(false);
		expect(supportsLongCacheUpgrade({ ...model, promptCache: { short: 300 } })).toBe(false);
		expect(supportsLongCacheUpgrade({ ...model, compat: { supportsLongCacheRetention: false } })).toBe(false);
		expect(supportsLongCacheUpgrade(undefined)).toBe(false);
	});
});

describe("mainAgentCacheRetention", () => {
	it("is short unless session-long-cache is loaded or PI_CACHE_RETENTION is long", () => {
		expect(mainAgentCacheRetention(model, {})).toBe("short");
		expect(mainAgentCacheRetention(model, { PI_CACHE_RETENTION: "long" })).toBe("long");
		setMainAgentLongCache(true);
		expect(mainAgentCacheRetention(model, {})).toBe("long");
		expect(mainAgentCacheRetention({ ...model, api: "openai-responses" }, {})).toBe("short");
	});
});

describe("promptCacheTtlMs", () => {
	it("reads the model's lifetime for the tier", () => {
		expect(promptCacheTtlMs(model, "short")).toBe(300_000);
		expect(promptCacheTtlMs(model, "long")).toBe(3_600_000);
		expect(promptCacheTtlMs({ promptCache: { short: 300 } }, "long")).toBeUndefined();
	});
});

describe("mainAgentCacheExpiry", () => {
	it("uses the main agent's retention for the latest cache touch", () => {
		const entries = [assistant(1_000, { cacheRead: 100, cacheWrite: 10 })];
		expect(mainAgentCacheExpiry(entries, model, {})).toEqual({ touchedAt: 1_000, ttlMs: 300_000, retention: "short" });
		setMainAgentLongCache(true);
		expect(mainAgentCacheExpiry(entries, model, {})).toEqual({ touchedAt: 1_000, ttlMs: 3_600_000, retention: "long" });
	});

	it("trusts the tier the provider reports for the latest write", () => {
		setMainAgentLongCache(true);
		// Written before the extension loaded: Anthropic reports no 1-hour tokens.
		expect(mainAgentCacheExpiry([assistant(1_000, { cacheRead: 100, cacheWrite: 10, cacheWrite1h: 0 })], model, {})?.retention)
			.toBe("short");
		expect(mainAgentCacheExpiry([assistant(1_000, { cacheRead: 100, cacheWrite: 10, cacheWrite1h: 10 })], model, {})?.retention)
			.toBe("long");
		// A read-only request says nothing about the tier.
		expect(mainAgentCacheExpiry([assistant(1_000, { cacheRead: 100, cacheWrite: 0, cacheWrite1h: 0 })], model, {})?.retention)
			.toBe("long");
	});

	it("skips other models and requests that did not touch the cache", () => {
		const entries = [
			assistant(1_000, { cacheWrite: 10 }),
			assistant(2_000, { input: 10 }),
			assistant(3_000, { cacheRead: 10 }, "other"),
		];
		expect(mainAgentCacheExpiry(entries, model, {})?.touchedAt).toBe(1_000);
		expect(mainAgentCacheExpiry([assistant(1_000, { input: 10 })], model, {})).toBeUndefined();
	});

	it("counts cache-warming refreshes", () => {
		const entries = [
			assistant(1_000, { cacheWrite: 10 }),
			{ type: "usage", kind: "cache_warm", provider: model.provider, model: model.id, timestamp: new Date(5_000).toISOString(), usage: { cacheRead: 10 } },
		];
		expect(mainAgentCacheExpiry(entries as any, model, {})?.touchedAt).toBe(5_000);
	});
});
