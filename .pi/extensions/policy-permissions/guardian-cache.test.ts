import { describe, expect, it } from "vitest";
import { withoutEvidenceCaching } from "./guardian-cache.ts";

const marker = { cache_control: { type: "ephemeral" } };

describe("guardian prompt caching", () => {
	it("stops caching the evidence and keeps caching the shared instructions and tool", () => {
		const payload = {
			model: "claude",
			system: [{ type: "text", text: "rules", ...marker }],
			tools: [{ name: "guardian_classification", ...marker }],
			messages: [{ role: "user", content: [{ type: "text", text: "evidence", ...marker }] }],
		};
		const before = structuredClone(payload);

		expect(withoutEvidenceCaching(payload)).toEqual({
			...payload,
			messages: [{ role: "user", content: [{ type: "text", text: "evidence" }] }],
		});
		expect(payload).toEqual(before);
	});

	it.each([
		["string content", { messages: [{ role: "user", content: "evidence" }] }],
		["an OpenAI Responses payload", { input: [{ role: "user", content: "evidence" }] }],
		["a non-object", undefined],
	])("leaves %s unchanged", (_name, payload) => {
		expect(withoutEvidenceCaching(payload)).toBeUndefined();
	});
});
