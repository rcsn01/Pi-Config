import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatTokenCount, pickModelConfiguration, type ModelPickerPreviousSelection } from "../_shared/model-picker.ts";
import {
	parseProjectModelPreferences,
	type ModelSelectionMode,
	type StoredModelSelectionSettings,
} from "../_shared/model-selection.ts";
import {
	createModelSelectionPersistence,
	type CreateModelSelectionPersistence,
} from "../_shared/model-selection-persistence.ts";
import { DEFAULT_SENTINEL } from "../_shared/pi-defaults.ts";
import { declareProfileModelSlot } from "../_shared/profile-model-slots.ts";

const SLOTS: ReadonlyArray<{ mode: ModelSelectionMode; id: string; label: string; order: number }> = [
	{ mode: "normal", id: "main", label: "Main", order: 10 },
	{ mode: "plan", id: "plan", label: "Plan", order: 20 },
];

export function describeStoredSelection(stored: StoredModelSelectionSettings | undefined): string {
	if (!stored) return "not set";
	const model = stored.provider === DEFAULT_SENTINEL || stored.modelId === DEFAULT_SENTINEL
		? "Pi default model"
		: `${stored.provider}/${stored.modelId}`;
	const context = typeof stored.contextWindow === "number"
		? formatTokenCount(stored.contextWindow)
		: "catalogue context";
	return `${model} · ${stored.thinkingLevel} · ${context}`;
}

function previousSelection(stored: StoredModelSelectionSettings | undefined): ModelPickerPreviousSelection | undefined {
	if (!stored || stored.provider === DEFAULT_SENTINEL || stored.modelId === DEFAULT_SENTINEL) return undefined;
	return {
		provider: stored.provider,
		modelId: stored.modelId,
		thinkingLevel: stored.thinkingLevel === DEFAULT_SENTINEL ? undefined : stored.thinkingLevel,
		contextWindow: typeof stored.contextWindow === "number" ? stored.contextWindow : undefined,
	};
}

export interface ModelSelectorSlotDependencies {
	createPersistence?: CreateModelSelectionPersistence;
	pick?: (ctx: ExtensionContext, options: Parameters<typeof pickModelConfiguration>[1]) => ReturnType<typeof pickModelConfiguration>;
}

/** Declare the Main and Plan Profile model slots owned by `uiModelSelector`. */
export function declareModelSelectorSlots(dependencies: ModelSelectorSlotDependencies = {}): void {
	const createPersistence = dependencies.createPersistence ?? createModelSelectionPersistence;
	const pick = dependencies.pick ?? pickModelConfiguration;
	for (const slot of SLOTS) {
		declareProfileModelSlot({
			id: slot.id,
			label: slot.label,
			order: slot.order,
			describe: (document) => describeStoredSelection(parseProjectModelPreferences(document).profiles[slot.mode]),
			async edit(ctx, settingsPath) {
				const persistence = createPersistence(settingsPath);
				const picked = await pick(ctx, {
					previous: previousSelection(await persistence.load(slot.mode)),
					modelTitle: `Select ${slot.label} model`,
				});
				if (!picked) return;
				await persistence.save(slot.mode, {
					provider: picked.model.provider,
					modelId: picked.model.id,
					thinkingLevel: picked.thinkingLevel,
					contextWindow: picked.contextWindow,
				});
			},
		});
	}
}
