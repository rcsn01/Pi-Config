import { describe, expect, it } from "vitest";
import { describeSubagentModels } from "./profile-slot.ts";

describe("subagents Profile model slot", () => {
	it("summarizes the global assignment and counts agent overrides", () => {
		expect(describeSubagentModels({})).toBe("not set");
		expect(describeSubagentModels({
			subagents: {
				defaultModel: "anthropic/claude-opus-5-5",
				defaultThinkingLevel: "low",
				defaultContextWindow: 256000,
				agentModels: { explorer: "openai/gpt-6.1-sol" },
				agentThinkingLevels: { explorer: "high", worker: "medium" },
				agentContextWindows: { explorer: 256000, researcher: 128000 },
			},
		})).toBe("anthropic/claude-opus-5-5 · low · 256K context · 3 agent overrides");
	});

	it("rejects a non-object namespace", () => {
		expect(() => describeSubagentModels({ subagents: "bad" })).toThrow(/must be a JSON object/);
	});
});
