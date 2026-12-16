import { describe, expect, it } from "vitest";
import { createProfileModelSlotRegistry, type ProfileModelSlot } from "./profile-model-slots.ts";

function slot(id: string, order: number, label = id): ProfileModelSlot {
	return { id, label, order, describe: () => label, edit: async () => {} };
}

describe("profile model slot registry", () => {
	it("lists slots by order, then id", () => {
		const registry = createProfileModelSlotRegistry();
		registry.declare(slot("guardian", 50));
		registry.declare(slot("plan", 20));
		registry.declare(slot("main", 10));
		registry.declare(slot("alpha", 20));

		expect(registry.slots().map((entry) => entry.id)).toEqual(["main", "alpha", "plan", "guardian"]);
	});

	it("replaces a re-declared id", () => {
		const registry = createProfileModelSlotRegistry();
		registry.declare(slot("main", 10, "Old"));
		registry.declare(slot("main", 10, "New"));

		expect(registry.slots().map((entry) => entry.label)).toEqual(["New"]);
	});
});
