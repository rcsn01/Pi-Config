import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getProfileModelSlotRegistry } from "../_shared/profile-model-slots.ts";
import { declareModelSelectorSlots } from "./profile-slots.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function profileFile(value: unknown): string {
	const root = mkdtempSync(join(tmpdir(), "model-selector-slots-"));
	roots.push(root);
	const path = join(root, "profile.json");
	writeFileSync(path, JSON.stringify(value));
	return path;
}

const normal = { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", contextWindow: 500000 };

describe("model selector Profile model slots", () => {
	it("describes Main and Plan and saves a picked Plan model without touching Main", async () => {
		const pick = vi.fn(async () => ({
			model: { provider: "openai", id: "gpt-6.1-sol", contextWindow: 272000 } as any,
			thinkingLevel: "xhigh" as const,
			contextWindow: 272000,
		}));
		declareModelSelectorSlots({ pick });
		const slots = getProfileModelSlotRegistry().slots();
		const main = slots.find((slot) => slot.id === "main")!;
		const plan = slots.find((slot) => slot.id === "plan")!;
		const path = profileFile({ keep: 1, uiModelSelector: { profiles: { normal } } });

		expect(main.describe(JSON.parse(readFileSync(path, "utf8")))).toBe("anthropic/claude-opus-5-5 · high · 500K");
		expect(plan.describe(JSON.parse(readFileSync(path, "utf8")))).toBe("not set");

		await plan.edit({} as any, path);

		expect(pick).toHaveBeenCalledWith({}, { previous: undefined, modelTitle: "Select Plan model" });
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved.keep).toBe(1);
		expect(saved.uiModelSelector.profiles.normal).toEqual(normal);
		expect(plan.describe(saved)).toBe("openai/gpt-6.1-sol · xhigh · 272K");
	});

	it("seeds the picker with the stored selection and leaves the file alone when cancelled", async () => {
		const pick = vi.fn(async () => undefined);
		declareModelSelectorSlots({ pick });
		const main = getProfileModelSlotRegistry().slots().find((slot) => slot.id === "main")!;
		const path = profileFile({ uiModelSelector: { profiles: { normal } } });
		const before = readFileSync(path, "utf8");

		await main.edit({} as any, path);

		expect(pick).toHaveBeenCalledWith({}, {
			previous: { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", contextWindow: 500000 },
			modelTitle: "Select Main model",
		});
		expect(readFileSync(path, "utf8")).toBe(before);
	});
});
