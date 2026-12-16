/**
 * Profile model slot registry shared by the model-owning extensions and the
 * `/profile` editor in config-profiles.
 *
 * Each extension that stores a model in a Profile document declares one slot
 * per model it owns (Main and Plan, Subagents, Advisor, Guardian). The slot
 * describes the stored value and runs the owner's own picker against any
 * Profile path, so validation and serialization stay with the owner. The
 * editor only lists slots and reloads afterwards.
 *
 * Like the status registry, the registry lives on `globalThis` under a
 * `Symbol.for` key because each extension loads its own copy of shared
 * modules. Re-declaring an id replaces the previous declaration, so a reload
 * swaps in the new extension instance's closures.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ProfileModelSlot {
	readonly id: string;
	readonly label: string;
	/** Ascending display order. */
	readonly order: number;
	/** One-line summary of this slot in a Profile document; may throw for invalid settings. */
	describe(document: Record<string, unknown>): string;
	/**
	 * Run the owner's picker and save the choice to the Profile document at
	 * `settingsPath`. Cancelling leaves the document unchanged.
	 */
	edit(ctx: ExtensionContext, settingsPath: string): Promise<void>;
}

export interface ProfileModelSlotRegistry {
	declare(slot: ProfileModelSlot): void;
	slots(): readonly ProfileModelSlot[];
}

export function createProfileModelSlotRegistry(): ProfileModelSlotRegistry {
	const slots = new Map<string, ProfileModelSlot>();
	return {
		declare(slot) {
			slots.set(slot.id, slot);
		},
		slots() {
			return [...slots.values()].sort((left, right) => (left.order - right.order) || left.id.localeCompare(right.id));
		},
	};
}

const REGISTRY_KEY = Symbol.for("pi-config.profile-model-slots.v1");

export function getProfileModelSlotRegistry(): ProfileModelSlotRegistry {
	const globals = globalThis as typeof globalThis & { [REGISTRY_KEY]?: ProfileModelSlotRegistry };
	return globals[REGISTRY_KEY] ??= createProfileModelSlotRegistry();
}

export function declareProfileModelSlot(slot: ProfileModelSlot): void {
	getProfileModelSlotRegistry().declare(slot);
}
