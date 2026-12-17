import { getModels, streamSimple } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { withLongCacheTtl } from "./long-cache.ts";

const model = getModels("anthropic").find((candidate) => candidate.api === "anthropic-messages")!;

const context: any = {
	systemPrompt: "You are a test.",
	tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
	messages: [
		{ role: "user", content: "hi", timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 2,
		},
		{ role: "user", content: "again", timestamp: 3 },
	],
};

/** The payload pi-ai builds for `context`, captured before anything is sent. */
async function piPayload(apiKey: string, cacheRetention: "short" | "long"): Promise<any> {
	let payload: unknown;
	const stream = streamSimple(model, context, {
		apiKey,
		sessionId: "session",
		cacheRetention,
		onPayload: (built: unknown) => {
			payload = built;
			throw new Error("captured");
		},
	});
	await stream.result().catch(() => undefined);
	if (!payload) throw new Error("pi-ai built no payload");
	return payload;
}

function markers(value: unknown): unknown[] {
	if (Array.isArray(value)) return value.flatMap(markers);
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, child]) => key === "cache_control" ? [child] : markers(child));
}

describe("withLongCacheTtl", () => {
	it.each([
		["an API key", "sk-ant-api-test"],
		["a Claude subscription", "sk-ant-oat01-test"],
	])("turns pi's 5-minute payload into the one pi builds for long retention (%s)", async (_label, apiKey) => {
		const short = await piPayload(apiKey, "short");
		const long = await piPayload(apiKey, "long");
		expect(markers(short).length).toBeGreaterThanOrEqual(3);
		expect(markers(long).every((marker: any) => marker.ttl === "1h")).toBe(true);

		expect(withLongCacheTtl(short)).toEqual(long);
	});

	it("leaves the input payload unchanged and shares untouched subtrees", async () => {
		const short = await piPayload("sk-ant-api-test", "short");
		const before = JSON.stringify(short);
		const rewritten = withLongCacheTtl(short)!;

		expect(JSON.stringify(short)).toBe(before);
		expect(rewritten.messages).not.toBe(short.messages);
		expect((rewritten.messages as any[])[1]).toBe(short.messages[1]);
	});

	it("upgrades explicit 5-minute markers and keeps 1-hour ones", () => {
		const payload = {
			model: "claude",
			messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "5m" } }] }],
			system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		};
		expect(markers(withLongCacheTtl(payload))).toEqual([
			{ type: "ephemeral", ttl: "1h" },
			{ type: "ephemeral", ttl: "1h" },
		]);
	});

	it("returns undefined when there is nothing to change", () => {
		expect(withLongCacheTtl({ model: "claude", messages: [{ role: "user", content: "x" }] })).toBeUndefined();
		expect(withLongCacheTtl({
			model: "claude",
			messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] }],
		})).toBeUndefined();
	});

	it("ignores payloads that are not Anthropic Messages requests", () => {
		expect(withLongCacheTtl(undefined)).toBeUndefined();
		expect(withLongCacheTtl({ input: [], cache_control: { type: "ephemeral" } })).toBeUndefined();
		expect(withLongCacheTtl({ model: "claude", messages: "x" })).toBeUndefined();
	});

	it("does not touch text that mentions cache_control", () => {
		const payload = { model: "claude", messages: [{ role: "user", content: "\"cache_control\": {\"type\": \"ephemeral\"}" }] };
		expect(withLongCacheTtl(payload)).toBeUndefined();
	});
});
