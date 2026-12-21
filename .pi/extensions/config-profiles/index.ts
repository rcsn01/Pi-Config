import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { declareStatus } from "../_shared/status-registry.ts";
import { resolve } from "node:path";
import type { PiNativeDefaults } from "../_shared/pi-defaults.ts";
import { applySelectionFromDocument } from "../_shared/model-selection-runtime.ts";
import {
	CONFIG_PROFILES_ENTRY_TYPE,
	readGlobalProfile,
	sessionProfileName,
	writeGlobalProfile,
} from "../_shared/profile-document.ts";
import { pickGuiOption, pickGuiOptionWithKeys } from "../_shared/gui-option-list.ts";
import { getProfileModelSlotRegistry, type ProfileModelSlot } from "../_shared/profile-model-slots.ts";
import { pickSelectScreen } from "../_shared/select-screen.ts";
import { registerSessionProfileBinding, wireSessionProfileBinding } from "../_shared/session-profile-binding.ts";
import { PROJECT_SETTINGS_PATH } from "../_shared/settings-document.ts";
import { createProfileStore, type ProfileStore } from "./profile-store.ts";
import {
	createAndActivateProfile,
	createProfileTransitionLifecycle,
	deleteActiveProfile,
	reapplyActiveProfile,
	switchProfile,
	type ProfileTransitionLifecycleAdapter,
	type ProfileTransitionNotice,
	type ProfileTransitionRequest,
} from "./profile-transition-lifecycle.ts";

const PROFILE_STATUS_ID = "profile";
declareStatus({ id: PROFILE_STATUS_ID, style: "muted", order: 10, placement: "stats" });

export interface ConfigProfilesDependencies {
	settingsPath?: string;
	store?: ProfileStore;
	output?: (message: string) => void;
	nativeDefaults?: PiNativeDefaults;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function renderProfileTransitionNotice(
	ctx: ExtensionCommandContext,
	notice: ProfileTransitionNotice,
): void {
	switch (notice.kind) {
		case "profile-model-applied":
			ctx.ui.notify(`Profile model: ${notice.selection.provider}/${notice.selection.modelId}`, "info");
			return;
		case "profile-model-apply-failed":
			ctx.ui.notify(`Could not apply the profile model: ${errorMessage(notice.cause)}`, "error");
			return;
		case "profile-switched":
			ctx.ui.notify(`Switched to profile "${notice.name}". Reloading…`, "info");
			return;
		case "profile-added":
			ctx.ui.notify(`Added profile "${notice.name}". Reloading…`, "info");
			return;
		case "active-profile-deleted":
			ctx.ui.notify(
				`Deleted profile "${notice.name}". Switched to "${notice.replacement}". Reloading…`,
				"info",
			);
			return;
		case "active-profile-reapplied":
			ctx.ui.notify(`Saved profile "${notice.name}". Reloading…`, "info");
	}
}

const REPLACE_GLOBAL_DEFAULT = "replace";
const KEEP_GLOBAL_DEFAULT = "keep";

/**
 * After `/profile` switches to or creates `name`: make it the global default
 * profile when there is none, or ask before replacing a different one.
 * Without a UI nothing changes. Failures are reported, never thrown, so the
 * profile switch itself still completes.
 */
async function offerGlobalDefault(name: string, ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) return;
	try {
		const current = readGlobalProfile();
		if (current === name) return;
		if (current !== undefined) {
			const choice = await pickGuiOption(ctx, {
				title: `Make "${name}" the global default profile?`,
				message: `Projects without their own profile use "${current}".`,
				options: [
					{ label: `Replace "${current}" with "${name}"`, value: REPLACE_GLOBAL_DEFAULT },
					{ label: `Keep "${current}"`, value: KEEP_GLOBAL_DEFAULT },
				],
			});
			if (choice !== REPLACE_GLOBAL_DEFAULT) return;
		}
		writeGlobalProfile(name);
		ctx.ui.notify(`"${name}" is now the global default profile for projects without their own.`, "info");
	} catch (error) {
		ctx.ui.notify(`Could not update the global default profile: ${errorMessage(error)}`, "error");
	}
}

/** Remove a deleted profile as the global default so new sessions do not bind to a missing file. */
function forgetDeletedGlobalDefault(name: string, ctx: ExtensionCommandContext): void {
	try {
		if (readGlobalProfile() !== name) return;
		writeGlobalProfile(undefined);
		ctx.ui.notify(`"${name}" is no longer the global default profile. No global default is set.`, "warning");
	} catch (error) {
		ctx.ui.notify(`Could not clear the global default profile: ${errorMessage(error)}`, "error");
	}
}

const ADD_PROFILE_ACTION = "\u0000add-profile";
const DELETE_PROFILE_ACTION = "\u0000delete-profile";
const DEFAULT_PROFILE_NAME = "default";
const EDIT_PROFILE_KEY = "e";

function describeSlot(slot: ProfileModelSlot, document: Record<string, unknown>): string {
	try {
		return slot.describe(document);
	} catch (error) {
		return `invalid: ${errorMessage(error)}`;
	}
}

function profileListMessage(store: ProfileStore, active: string | undefined): string {
	const profiles = store.listProfiles();
	if (profiles.length === 0) return "No settings profiles found. Create one in .pi/profiles/<name>.json.";
	return [
		"Settings profiles:",
		...profiles.map((name) => `  ${name === active ? "*" : "-"} ${name}`),
		"Usage: /profile <name>",
	].join("\n");
}

export function createConfigProfilesExtension(dependencies: ConfigProfilesDependencies = {}) {
	return function configProfilesExtension(pi: ExtensionAPI): void {
		const requestedSettingsPath = dependencies.settingsPath;
		const store = dependencies.store ?? createProfileStore({
			settingsPath: requestedSettingsPath ?? PROJECT_SETTINGS_PATH,
		});
		if (requestedSettingsPath !== undefined && resolve(requestedSettingsPath) !== resolve(store.settingsPath)) {
			throw new Error(
				`Config profiles settingsPath ${requestedSettingsPath} does not match the injected ProfileStore path ${store.settingsPath}.`,
			);
		}
		const output = dependencies.output ?? console.log;

		let sessionProfile: string | undefined;
		let profileInitializationStarted = false;
		let profileInitializationDisposed = false;

		const updateStatus = (ctx: ExtensionContext, profile: string | undefined): void => {
			if (ctx.hasUI) ctx.ui.setStatus(PROFILE_STATUS_ID, profile);
		};

		const profileInitialization = registerSessionProfileBinding(
			{
				settingsPath: store.settingsPath,
				profilesDirectory: store.profilesDirectory,
			},
			{
				name: "config-profiles",
				validateMarkerProfile: (profileName) => {
					store.readProfile(profileName);
				},
				appendProfileEntry: (profileName) => {
					pi.appendEntry(CONFIG_PROFILES_ENTRY_TYPE, { active: profileName });
				},
				onMarkerFailure: (error, ctx) => {
					sessionProfile = undefined;
					updateStatus(ctx, undefined);
					ctx.ui.notify(`Could not load the active settings profile: ${errorMessage(error)}`, "error");
				},
				initialize(binding, _event, ctx) {
					profileInitializationStarted = true;
					profileInitializationDisposed = false;
					sessionProfile = binding.profileName;
					updateStatus(ctx, binding.profileName);
				},
				dispose: (_binding, ctx) => {
					sessionProfile = undefined;
					profileInitializationStarted = false;
					profileInitializationDisposed = true;
					updateStatus(ctx, undefined);
				},
			},
		);

		const runProfileTransition = (
			request: ProfileTransitionRequest,
			ctx: ExtensionCommandContext,
		) => {
			const adapter: ProfileTransitionLifecycleAdapter = {
				switchProfile: async (name) => {
					await store.switchProfile(ctx.cwd, name);
					await offerGlobalDefault(name, ctx);
				},
				createProfile: async (name, source) => {
					await store.createProfile(ctx.cwd, name, source);
					await offerGlobalDefault(name, ctx);
				},
				deleteProfile: async (name, options) => {
					await store.deleteProfile(ctx.cwd, name, options);
					forgetDeletedGlobalDefault(name, ctx);
				},
				readProfile: (name) => store.readProfile(name),
				publishSessionProfile: (name) => {
					// Remember the session's Profile before reload so sibling extensions
					// re-read the same Profile at the next session boundary.
					pi.appendEntry(CONFIG_PROFILES_ENTRY_TYPE, { active: name });
					sessionProfile = name;
				},
				getCurrentModelKey: () => ctx.model
					? `${ctx.model.provider}/${ctx.model.id}`
					: undefined,
				applyProfileSelection: (document) => applySelectionFromDocument(
					pi,
					ctx,
					document,
					dependencies.nativeDefaults,
				),
				reportNotice: (notice) => renderProfileTransitionNotice(ctx, notice),
				reload: () => ctx.reload(),
			};
			return createProfileTransitionLifecycle(adapter).transition(request);
		};

		const addProfile = async (source: string | undefined, ctx: ExtensionCommandContext): Promise<void> => {
			const enteredName = await ctx.ui.input("New settings profile name", "profile-name");
			const name = enteredName?.trim() ?? "";
			if (!name) return;

			try {
				await runProfileTransition(createAndActivateProfile(name, source), ctx);
			} catch (error) {
				ctx.ui.notify(`Could not add settings profile: ${errorMessage(error)}`, "error");
			}
		};

		const deleteProfile = async (sessionCurrent: string | undefined, ctx: ExtensionCommandContext): Promise<void> => {
			try {
				const deletableProfiles = store.listProfiles().filter((name) => name !== DEFAULT_PROFILE_NAME);
				if (deletableProfiles.length === 0) {
					ctx.ui.notify("No profiles can be deleted. The default profile is kept as a fallback.", "warning");
					return;
				}

				const name = await pickGuiOption(ctx, {
					title: "Delete settings profile",
					message: "The default profile is kept as the fallback.",
					options: deletableProfiles.map((profile) => ({
						label: profile,
						value: profile,
						checked: profile === sessionCurrent,
					})),
				});
				if (!name) return;

				const confirmed = await ctx.ui.confirm(
					`Delete settings profile "${name}"?`,
					"This cannot be undone.",
				);
				if (!confirmed) return;

				const sessionOwnsProfile = sessionCurrent === name;
				if (sessionOwnsProfile) {
					await runProfileTransition(deleteActiveProfile(name), ctx);
				} else {
					await store.deleteProfile(ctx.cwd, name, { replaceMarker: false });
					ctx.ui.notify(`Deleted profile "${name}".`, "info");
					forgetDeletedGlobalDefault(name, ctx);
				}
			} catch (error) {
				ctx.ui.notify(`Could not delete settings profile: ${errorMessage(error)}`, "error");
			}
		};

		/**
		 * List every declared model slot of one Profile and run the owning
		 * extension's picker for the chosen row. Edits are saved as they are
		 * made; edits to the session's own Profile reload Pi once on close.
		 */
		const editProfileModels = async (
			name: string,
			sessionCurrent: string | undefined,
			ctx: ExtensionCommandContext,
		): Promise<void> => {
			const slots = getProfileModelSlotRegistry().slots();
			if (slots.length === 0) {
				ctx.ui.notify("No extension that stores profile models is loaded.", "warning");
				return;
			}
			const settingsPath = store.profilePath(name);
			const isSessionProfile = name === sessionCurrent;
			let changed = false;
			let lastSlot: string | undefined;
			while (true) {
				const document = store.readProfile(name);
				const slotId = await pickSelectScreen(ctx, {
					title: `Edit profile "${name}"`,
					subtitle: isSessionProfile
						? "Changes save immediately. Pi reloads when you close this page."
						: "Changes save immediately.",
					items: slots.map((slot) => ({
						value: slot.id,
						label: slot.label,
						description: describeSlot(slot, document),
					})),
					currentValue: lastSlot,
					columns: { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 16 },
					confirmVerb: "select",
					cancelVerb: "close",
				});
				const slot = slots.find((candidate) => candidate.id === slotId);
				if (!slot) break;
				lastSlot = slot.id;
				const before = JSON.stringify(document);
				try {
					await slot.edit(ctx, settingsPath);
				} catch (error) {
					ctx.ui.notify(`Could not change the ${slot.label} model: ${errorMessage(error)}`, "error");
				}
				if (JSON.stringify(store.readProfile(name)) !== before) changed = true;
			}
			if (changed && isSessionProfile) await runProfileTransition(reapplyActiveProfile(name), ctx);
		};

		wireSessionProfileBinding(pi, profileInitialization, {
			afterStop: (ctx) => {
				if (!profileInitializationStarted && !profileInitializationDisposed) {
					sessionProfile = undefined;
					updateStatus(ctx, undefined);
				}
			},
		});

		pi.on("session_tree", async (_event, ctx) => {
			sessionProfile = sessionProfileName(ctx.sessionManager.getBranch());
			updateStatus(ctx, sessionProfile);
		});

		pi.registerCommand("profile", {
			description: "Switch the complete project settings profile",
			getArgumentCompletions: (prefix: string) => {
				try {
					const items = store.listProfiles()
						.filter((name) => name.startsWith(prefix))
						.map((name) => ({ value: name, label: name }));
					return items.length > 0 ? items : null;
				} catch {
					return null;
				}
			},
			handler: async (args, ctx) => {
				let name = args.trim();
				// Use the binding captured at session_start rather than a marker another
				// session may have changed.
				const sessionCurrent = sessionProfile;
				try {
					if (!name) {
						if (!ctx.hasUI) {
							output(profileListMessage(store, sessionCurrent));
							return;
						}

						const profiles = store.listProfiles();
						const choice = await pickGuiOptionWithKeys(ctx, {
							title: "Select settings profile",
							message: "Profiles replace the complete .pi/settings.json document.",
							options: [
								...profiles.map((profile) => ({
									label: profile,
									value: profile,
									checked: profile === sessionCurrent,
								})),
								{ label: "Add profile", value: ADD_PROFILE_ACTION, spacerBefore: profiles.length > 0 },
								{ label: "Delete profile", value: DELETE_PROFILE_ACTION },
							],
						}, [{
							key: EDIT_PROFILE_KEY,
							description: "edit models",
							appliesTo: (value) => value !== ADD_PROFILE_ACTION && value !== DELETE_PROFILE_ACTION,
						}]);
						if (!choice) return;
						const selected = choice.value;
						if (choice.key === EDIT_PROFILE_KEY) {
							try {
								await editProfileModels(selected, sessionCurrent, ctx);
							} catch (error) {
								ctx.ui.notify(`Could not edit settings profile: ${errorMessage(error)}`, "error");
							}
							return;
						}
						if (selected === ADD_PROFILE_ACTION) {
							await addProfile(sessionCurrent, ctx);
							return;
						}
						if (selected === DELETE_PROFILE_ACTION) {
							await deleteProfile(sessionCurrent, ctx);
							return;
						}
						name = selected;
					}

					if (name === sessionCurrent) {
						ctx.ui.notify(`Profile "${name}" is already active.`, "info");
						return;
					}

					// The marker write may be a no-op while this session still needs
					// rebinding (its entry differs), so the switch proceeds regardless.
					await runProfileTransition(switchProfile(name), ctx);
					return;
				} catch (error) {
					ctx.ui.notify(`Could not switch settings profile: ${errorMessage(error)}`, "error");
				}
			},
		});
	};
}

export default createConfigProfilesExtension();
