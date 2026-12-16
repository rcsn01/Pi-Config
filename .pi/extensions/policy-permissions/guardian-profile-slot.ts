import { formatTokenCount, modelKey, pickModelConfiguration } from "../_shared/model-picker.ts";
import { resolveModelReference } from "../_shared/model-reference.ts";
import { resolveModelContext } from "../_shared/model-selection.ts";
import { declareProfileModelSlot } from "../_shared/profile-model-slots.ts";
import { disposeAutoReviewer } from "./guardian-runner.ts";
import { loadGuardianSettings, parseGuardianSettings, saveGuardianSettings } from "./guardian-settings.ts";

/** Declare the Guardian Profile model slot; edits run the /guardian picker against any Profile path. */
export function declareGuardianProfileSlot(): void {
	declareProfileModelSlot({
		id: "guardian",
		label: "Guardian",
		order: 50,
		describe(document) {
			const settings = parseGuardianSettings(document);
			return settings
				? `${settings.provider}/${settings.modelId} · ${settings.thinkingLevel} · ${formatTokenCount(settings.contextWindow)}`
				: "not set";
		},
		async edit(ctx, settingsPath) {
			const current = loadGuardianSettings(settingsPath);
			const configuredModel = current
				? await resolveModelReference(ctx, { provider: current.provider, modelId: current.modelId }, {
					optional: true,
					scope: "ignore",
				})
				: undefined;
			const selection = await pickModelConfiguration(ctx, {
				previous: current,
				currentModel: configuredModel ? resolveModelContext(configuredModel) : undefined,
				modelTitle: "Select Guardian model",
				thinkingTitle: (model) => `Guardian thinking · ${modelKey(model)}`,
				contextTitle: (model) => `Guardian context · ${modelKey(model)}`,
			});
			if (!selection) return;
			await saveGuardianSettings(settingsPath, selection);
			// The next review recreates the reviewer with the saved model.
			await disposeAutoReviewer();
		},
	});
}
