import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { globalPiConfigPath, piConfigPath } from "../_shared/pi-config.ts";
import { getStatusRegistry } from "../_shared/status-registry.ts";
import { registerSessionProfileBinding } from "../_shared/session-profile-binding.ts";
import { declareProfileModelSlot } from "../_shared/profile-model-slots.ts";
import { createConfigProfilesExtension } from "./index.ts";

const selectScreen = vi.hoisted(() => ({ pick: vi.fn() }));
vi.mock("../_shared/select-screen.ts", () => ({ pickSelectScreen: selectScreen.pick }));
import { createProfileStore, type ProfileStore } from "./profile-store.ts";

interface HarnessOptions {
	settingsPath?: string;
	normalizedSettingsPath?: boolean;
	profiles?: string[];
	active?: string;
	cwd?: string;
	switchError?: Error;
	createError?: Error;
	deleteError?: Error;
	nativeDefaults?: { provider: string; modelId: string; thinkingLevel?: string };
	readProfileDocument?: Record<string, unknown>;
	readProfileError?: Error;
	appendError?: Error;
	model?: { provider: string; id: string };
	branchEntries?: unknown[];
	setModelResult?: boolean;
}

const DEFAULT_MODEL = { provider: "ollama", id: "deepseek-v4-flash:0731-cloud" };

function createHarness(options: HarnessOptions = {}) {
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	const commands = new Map<string, any>();
	// Project layout: settings and profiles under <root>/.pi, marker in
	// <root>/.pi/pi-config.json, ctx.cwd = <root>.
	const projectRoot = mkdtempSync(join(tmpdir(), "pi-config-profiles-"));
	tempDirectories.push(projectRoot);
	const settingsPath = join(projectRoot, ".pi", "settings.json");
	const profilesDirectory = join(projectRoot, ".pi", "profiles");
	mkdirSync(profilesDirectory, { recursive: true });
	writeFileSync(settingsPath, "{}\n");
	const writeMarker = (name: string) =>
		writeFileSync(piConfigPath(projectRoot), `${JSON.stringify({ profile: name }, null, 2)}\n`);
	writeMarker(options.active ?? "default");
	const switchProfile = vi.fn(async (_cwd: string, name: string) => {
		if (options.switchError) throw options.switchError;
		return { changed: name !== (options.active ?? "default"), active: name };
	});
	const createProfile = vi.fn(async (_cwd: string, name: string, source?: string) => {
		if (options.createError) throw options.createError;
		return { name, source };
	});
	const deleteProfile = vi.fn(async (_cwd: string, name: string, deleteOptions?: { replaceMarker?: boolean }) => {
		if (options.deleteError) throw options.deleteError;
		return {
			name,
			replacement: "default" as const,
			markerReplaced: deleteOptions?.replaceMarker ?? name === (options.active ?? "default"),
		};
	});
	const readProfile = vi.fn(() => {
		if (options.readProfileError) throw options.readProfileError;
		return options.readProfileDocument ?? {};
	});
	const store: ProfileStore = {
		settingsPath,
		profilesDirectory,
		listProfiles: vi.fn(() => options.profiles ?? ["default", "focused"]),
		readProfile,
		createProfile,
		deleteProfile,
		switchProfile,
		profilePath: vi.fn((name: string) => join(profilesDirectory, `${name}.json`)),
	};
	const notify = vi.fn();
	const setStatus = vi.fn();
	const output = vi.fn();
	const reload = vi.fn(async () => {});
	const select = vi.fn();
	const input = vi.fn();
	const confirm = vi.fn();
	const setModel = vi.fn(async () => options.setModelResult ?? true);
	const setThinkingLevel = vi.fn();
	const appendEntry = vi.fn(() => {
		if (options.appendError) throw options.appendError;
	});
	const modelRegistry = {
		refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
		find: vi.fn((provider: string, id: string) => ({
			provider,
			id,
			name: id,
			contextWindow: 256000,
			reasoning: true,
		})),
	};
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: options.cwd ?? projectRoot,
		isProjectTrusted: vi.fn(() => false),
		ui: { notify, select, input, confirm, setStatus },
		reload,
		model: options.model ?? DEFAULT_MODEL,
		scopedModels: [],
		modelRegistry,
		sessionManager: { getBranch: vi.fn(() => options.branchEntries ?? []) },
	};
	const pi = {
		on: vi.fn((event: string, handler: (event: any, ctx: any) => unknown) => handlers.set(event, handler)),
		registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)),
		setModel,
		setThinkingLevel,
		appendEntry,
	};
	const requestedSettingsPath = options.normalizedSettingsPath
		? `${settingsPath}/./`
		: options.settingsPath;
	createConfigProfilesExtension({
		settingsPath: requestedSettingsPath,
		store,
		output,
		nativeDefaults: options.nativeDefaults,
	})(pi as any);
	const emit = async (event: string, reason = "startup") =>
		handlers.get(event)?.({ type: event, reason }, ctx);
	const runProfileCommand = async (args: string, context = ctx) => {
		await emit("session_start", "startup");
		for (const mock of [appendEntry, notify, setStatus, reload, switchProfile, createProfile, deleteProfile, readProfile, setModel, setThinkingLevel]) {
			mock.mockClear();
		}
		return commands.get("profile").handler(args, context);
	};
	return {
		commands,
		ctx,
		emit,
		runProfileCommand,
		store,
		notify,
		setStatus,
		output,
		reload,
		select,
		input,
		confirm,
		switchProfile,
		createProfile,
		deleteProfile,
		readProfile,
		setModel,
		setThinkingLevel,
		appendEntry,
		modelRegistry,
		settingsPath,
		writeMarker,
	};
}

const tempDirectories: string[] = [];

const globalDocument = (): Record<string, unknown> | undefined => {
	try {
		return JSON.parse(readFileSync(globalPiConfigPath(), "utf8"));
	} catch {
		return undefined;
	}
};
const writeGlobalDocument = (document: Record<string, unknown>) =>
	writeFileSync(globalPiConfigPath(), `${JSON.stringify(document)}\n`);

afterEach(() => {
	rmSync(globalPiConfigPath(), { force: true });
	while (tempDirectories.length > 0) {
		rmSync(tempDirectories.pop()!, { recursive: true, force: true });
	}
});

describe("config profiles extension", () => {
	it("declares the profile status", () => {
		expect(getStatusRegistry().declarations()).toContainEqual({
			id: "profile",
			style: "muted",
			order: 10,
			placement: "stats",
		});
	});

	it("rejects a settings path that conflicts with an injected ProfileStore", () => {
		expect(() => createHarness({ settingsPath: join("/other-project", "settings.json") }))
			.toThrow(/does not match the injected ProfileStore path/);
	});

	it("accepts a normalized-equivalent settings path with an injected ProfileStore", () => {
		expect(() => createHarness({ normalizedSettingsPath: true })).not.toThrow();
	});

	it("coordinates an injected ProfileStore using a custom directory", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-config-profiles-custom-"));
		tempDirectories.push(root);
		const settingsPath = join(root, ".pi", "settings.json");
		const profilesDirectory = join(root, "custom-profiles");
		mkdirSync(profilesDirectory, { recursive: true });
		mkdirSync(join(root, ".pi"));
		writeFileSync(settingsPath, "{}\n");
		writeFileSync(piConfigPath(root), `${JSON.stringify({ profile: "focused" })}\n`);
		writeFileSync(join(profilesDirectory, "focused.json"), "{}\n");
		const store = createProfileStore({ settingsPath, profilesDirectory });
		const handlers = new Map<string, (event: any, ctx: any) => unknown>();
		const appendEntry = vi.fn();
		const pi = {
			on: (event: string, handler: (event: any, ctx: any) => unknown) => handlers.set(event, handler),
			registerCommand: vi.fn(),
			setModel: vi.fn(),
			setThinkingLevel: vi.fn(),
			appendEntry,
		};
		createConfigProfilesExtension({ store, output: vi.fn() })(pi as any);
		const initialize = vi.fn();
		const registration = registerSessionProfileBinding(
			{ settingsPath, profilesDirectory },
			{ name: "tools-advisor", initialize },
		);
		const ctx = {
			hasUI: true,
			ui: { notify: vi.fn(), setStatus: vi.fn() },
			cwd: root,
			isProjectTrusted: () => false,
			sessionManager: { getBranch: vi.fn(() => []) },
		} as any;
		const event = { type: "session_start", reason: "startup" } as any;
		const shutdown = { type: "session_shutdown", reason: "quit" } as any;

		try {
			await registration.start(event, ctx);
			expect(appendEntry).toHaveBeenCalledWith("configProfiles", { active: "focused" });
			expect(initialize).toHaveBeenCalledWith(
				expect.objectContaining({ settingsPath: join(profilesDirectory, "focused.json") }),
				event,
				ctx,
			);
		} finally {
			await registration.stop(shutdown, ctx).catch(() => {});
			registration.unregister();
			await handlers.get("session_shutdown")?.(shutdown, ctx);
		}
	});

	it("records and publishes the active profile on startup", async () => {
		const harness = createHarness({ active: "default" });
		await harness.emit("session_start", "startup");
		expect(harness.readProfile).toHaveBeenCalledWith("default");
		expect(harness.appendEntry).toHaveBeenCalledWith("configProfiles", { active: "default" });
		expect(harness.setStatus).toHaveBeenCalledWith("profile", "default");
	});

	it("records the active profile on resume, fork, and unseeded new boundaries", async () => {
		for (const reason of ["resume", "fork", "new"] as const) {
			const harness = createHarness({ active: "default" });
			await harness.emit("session_start", reason);
			expect(harness.appendEntry).toHaveBeenCalledWith("configProfiles", { active: "default" });
		}
	});

	it("keeps the remembered profile on startup, resume, and fork even when the marker changed", async () => {
		for (const reason of ["startup", "resume", "fork"] as const) {
			const harness = createHarness({
				active: "github",
				branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
			});
			await harness.emit("session_start", reason);

			expect(harness.setStatus).toHaveBeenCalledWith("profile", "focused");
			expect(harness.readProfile).not.toHaveBeenCalled();
			expect(harness.appendEntry).not.toHaveBeenCalled();
		}
	});

	it("publishes a profile seeded into a new session without replacing it from the active marker", async () => {
		const harness = createHarness({
			active: "github",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		await harness.emit("session_start", "new");

		expect(harness.setStatus).toHaveBeenCalledWith("profile", "focused");
		expect(harness.readProfile).not.toHaveBeenCalled();
		expect(harness.appendEntry).not.toHaveBeenCalled();
	});

	it("publishes the remembered session profile on reload without rewriting it", async () => {
		const harness = createHarness({
			active: "default",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		await harness.emit("session_start", "reload");
		expect(harness.readProfile).not.toHaveBeenCalled();
		expect(harness.appendEntry).not.toHaveBeenCalled();
		expect(harness.setStatus).toHaveBeenCalledWith("profile", "focused");
	});

	it("clears the profile status when the active profile file is missing", async () => {
		const harness = createHarness({ readProfileError: new Error("Cannot read /missing/default.json") });
		await harness.emit("session_start", "startup");
		expect(harness.appendEntry).not.toHaveBeenCalled();
		expect(harness.setStatus).toHaveBeenCalledWith("profile", undefined);
		expect(harness.notify).toHaveBeenCalledWith(
			expect.stringContaining("Cannot read /missing/default.json"),
			"error",
		);
	});

	it("clears the profile status on reload without a remembered entry", async () => {
		const harness = createHarness({ active: "default" });
		await harness.emit("session_start", "reload");
		expect(harness.setStatus).toHaveBeenCalledWith("profile", undefined);
		expect(harness.readProfile).not.toHaveBeenCalled();
		expect(harness.appendEntry).not.toHaveBeenCalled();
	});

	it("clears the profile status when remembering the marker binding fails", async () => {
		const harness = createHarness({ active: "default", appendError: new Error("append failed") });
		await harness.emit("session_start", "startup");

		expect(harness.readProfile).toHaveBeenCalledWith("default");
		expect(harness.setStatus).toHaveBeenLastCalledWith("profile", undefined);
		expect(harness.notify).toHaveBeenCalledWith(
			expect.stringContaining("append failed"),
			"error",
		);
	});

	it("publishes the remembered profile when the session tree changes", async () => {
		const harness = createHarness({
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		await harness.emit("session_tree");
		expect(harness.setStatus).toHaveBeenCalledWith("profile", "focused");
	});

	it("copies the session startup profile after another session changes the marker", async () => {
		const harness = createHarness({ active: "default" });
		await harness.emit("session_start", "startup");
		harness.writeMarker("focused");
		harness.select.mockResolvedValue("  Add profile");
		harness.input.mockResolvedValue("copy");
		await harness.commands.get("profile").handler("", harness.ctx);

		expect(harness.createProfile).toHaveBeenCalledWith(harness.ctx.cwd, "copy", "default");
	});

	it("clears the profile status on shutdown", async () => {
		const harness = createHarness({ active: "default" });
		await harness.emit("session_shutdown");
		expect(harness.setStatus).toHaveBeenCalledWith("profile", undefined);
	});

	it("clears the profile status once after coordinated initialization", async () => {
		const harness = createHarness({ active: "default" });
		await harness.emit("session_start");
		harness.setStatus.mockClear();
		await harness.emit("session_shutdown");
		expect(harness.setStatus).toHaveBeenCalledOnce();
		expect(harness.setStatus).toHaveBeenCalledWith("profile", undefined);
	});

	it("switches a direct argument, records the entry, notifies, and reloads exactly once", async () => {
		const harness = createHarness({ active: "default" });
		await harness.runProfileCommand("focused");
		expect(harness.switchProfile).toHaveBeenCalledWith(harness.ctx.cwd, "focused");
		expect(harness.appendEntry).toHaveBeenCalledWith("configProfiles", { active: "focused" });
		expect(harness.notify).toHaveBeenCalledWith('Switched to profile "focused". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	describe("global default profile", () => {
		it("becomes the switched-to profile when none is set", async () => {
			const harness = createHarness({ active: "default" });
			await harness.runProfileCommand("focused");
			expect(globalDocument()).toEqual({ profile: "focused" });
			expect(harness.select).not.toHaveBeenCalled();
			expect(harness.notify).toHaveBeenCalledWith(
				'"focused" is now the global default profile for projects without their own.',
				"info",
			);
			expect(harness.reload).toHaveBeenCalledOnce();
		});

		it("asks before replacing a different global default and keeps other keys", async () => {
			writeGlobalDocument({ profile: "openai", other: 1 });
			const harness = createHarness({ active: "default" });
			harness.select.mockResolvedValue('  Replace "openai" with "focused"');
			await harness.runProfileCommand("focused");
			expect(harness.select).toHaveBeenCalledWith('Make "focused" the global default profile?', [
				'  Replace "openai" with "focused"',
				'  Keep "openai"',
			]);
			expect(globalDocument()).toEqual({ profile: "focused", other: 1 });
			expect(harness.reload).toHaveBeenCalledOnce();
		});

		it.each([['  Keep "openai"'], [undefined]])("keeps the global default when the answer is %s", async (answer) => {
			writeGlobalDocument({ profile: "openai" });
			const harness = createHarness({ active: "default" });
			harness.select.mockResolvedValue(answer);
			await harness.runProfileCommand("focused");
			expect(globalDocument()).toEqual({ profile: "openai" });
			expect(harness.switchProfile).toHaveBeenCalledWith(harness.ctx.cwd, "focused");
			expect(harness.reload).toHaveBeenCalledOnce();
		});

		it("does not ask when the global default is already the new profile", async () => {
			writeGlobalDocument({ profile: "focused" });
			const harness = createHarness({ active: "default" });
			await harness.runProfileCommand("focused");
			expect(harness.select).not.toHaveBeenCalled();
			expect(globalDocument()).toEqual({ profile: "focused" });
		});

		it("leaves the global default alone without a UI", async () => {
			const harness = createHarness({ active: "default" });
			await harness.runProfileCommand("focused", { ...harness.ctx, hasUI: false });
			expect(globalDocument()).toBeUndefined();
			expect(harness.switchProfile).toHaveBeenCalledWith(harness.ctx.cwd, "focused");
		});

		it("is offered for a newly added profile", async () => {
			const harness = createHarness({ active: "default" });
			harness.select.mockResolvedValueOnce("  Add profile");
			harness.input.mockResolvedValue("fresh");
			await harness.runProfileCommand("");
			expect(globalDocument()).toEqual({ profile: "fresh" });
		});

		it("is not changed by a failed switch", async () => {
			const harness = createHarness({ active: "default", switchError: new Error("nope") });
			await harness.runProfileCommand("focused");
			expect(globalDocument()).toBeUndefined();
		});

		it("is cleared when that profile is deleted", async () => {
			writeGlobalDocument({ profile: "other", keep: true });
			const harness = createHarness({ profiles: ["default", "focused", "other"], active: "default" });
			harness.select.mockResolvedValueOnce("  Delete profile").mockResolvedValueOnce("  other");
			harness.confirm.mockResolvedValue(true);
			await harness.runProfileCommand("");
			expect(globalDocument()).toEqual({ keep: true });
			expect(harness.notify).toHaveBeenCalledWith(
				'"other" is no longer the global default profile. No global default is set.',
				"warning",
			);
		});

		it("is kept when a different profile is deleted", async () => {
			writeGlobalDocument({ profile: "focused" });
			const harness = createHarness({ profiles: ["default", "focused", "other"], active: "default" });
			harness.select.mockResolvedValueOnce("  Delete profile").mockResolvedValueOnce("  other");
			harness.confirm.mockResolvedValue(true);
			await harness.runProfileCommand("");
			expect(globalDocument()).toEqual({ profile: "focused" });
		});
	});

	it("applies the target profile's normal model before reloading", async () => {
		const harness = createHarness({
			active: "default",
			readProfileDocument: {
				uiModelSelector: {
					profiles: {
						normal: { provider: "ollama", modelId: "gpt-5.6-sol", thinkingLevel: "high", contextWindow: 256000 },
						plan: { provider: "ollama", modelId: "plan-model", thinkingLevel: "low", contextWindow: 131072 },
					},
				},
			},
		});
		await harness.runProfileCommand("focused");

		expect(harness.readProfile).toHaveBeenCalledWith("focused");
		expect(harness.setModel).toHaveBeenCalledWith(expect.objectContaining({
			provider: "ollama",
			id: "gpt-5.6-sol",
			contextWindow: 256000,
		}));
		expect(harness.setThinkingLevel).toHaveBeenCalledWith("high");
		expect(harness.notify).toHaveBeenCalledWith("Profile model: ollama/gpt-5.6-sol", "info");
		expect(harness.notify).toHaveBeenCalledWith('Switched to profile "focused". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
		// The model must be applied before the reload tears the runtime down.
		expect(harness.setModel.mock.invocationCallOrder[0]).toBeLessThan(harness.reload.mock.invocationCallOrder[0]);
	});

	it("applies the plan selection when plan mode is active", async () => {
		const harness = createHarness({
			active: "default",
			branchEntries: [{ type: "custom", customType: "plan-mode-state", data: { active: true } }],
			readProfileDocument: {
				uiModelSelector: {
					profiles: {
						normal: { provider: "ollama", modelId: "normal-model", thinkingLevel: "medium", contextWindow: 200000 },
						plan: { provider: "ollama", modelId: "plan-model", thinkingLevel: "low", contextWindow: 131072 },
					},
				},
			},
		});
		await harness.runProfileCommand("focused");

		expect(harness.setModel).toHaveBeenCalledWith(expect.objectContaining({ id: "plan-model", contextWindow: 131072 }));
		expect(harness.setThinkingLevel).toHaveBeenCalledWith("low");
	});

	it("resolves the default profile through Pi native settings", async () => {
		const harness = createHarness({
			active: "focused",
			nativeDefaults: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "max" },
			readProfileDocument: {
				uiModelSelector: {
					profiles: {
						normal: { provider: "default", modelId: "default", thinkingLevel: "default", contextWindow: "default" },
						plan: { provider: "default", modelId: "default", thinkingLevel: "default", contextWindow: "default" },
					},
				},
			},
		});
		await harness.runProfileCommand("default");

		expect(harness.setModel).toHaveBeenCalledWith(expect.objectContaining({
			provider: "openai-codex",
			id: "gpt-5.6-luna",
			contextWindow: 256000,
		}));
		expect(harness.setThinkingLevel).toHaveBeenCalledWith("max");
		expect(harness.notify).toHaveBeenCalledWith("Profile model: openai-codex/gpt-5.6-luna", "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("always applies the selection even when the model is unchanged", async () => {
		const harness = createHarness({
			active: "default",
			model: { provider: "ollama", id: "gpt-5.6-sol" },
			readProfileDocument: {
				uiModelSelector: {
					profiles: {
						normal: { provider: "ollama", modelId: "gpt-5.6-sol", thinkingLevel: "max", contextWindow: 256000 },
					},
				},
			},
		});
		await harness.runProfileCommand("focused");

		expect(harness.setModel).toHaveBeenCalledOnce();
		// No "Profile model:" notification when the session model already matches.
		expect(harness.notify).not.toHaveBeenCalledWith("Profile model: ollama/gpt-5.6-sol", "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("keeps the current model when the profile has no model selection", async () => {
		const harness = createHarness({
			active: "default",
			readProfileDocument: { compaction: { threshold: 0.1 } },
		});
		await harness.runProfileCommand("focused");

		expect(harness.setModel).not.toHaveBeenCalled();
		expect(harness.notify).not.toHaveBeenCalledWith(expect.stringContaining("Profile model:"), "info");
		expect(harness.notify).toHaveBeenCalledWith('Switched to profile "focused". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("reports a malformed model selection but still reloads", async () => {
		const harness = createHarness({
			active: "default",
			readProfileDocument: { uiModelSelector: { profiles: { normal: "not-an-object" } } },
		});
		await harness.runProfileCommand("focused");

		expect(harness.setModel).not.toHaveBeenCalled();
		expect(harness.notify).toHaveBeenCalledWith(
			expect.stringContaining("Could not apply the profile model:"),
			"error",
		);
		expect(harness.notify).toHaveBeenCalledWith('Switched to profile "focused". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("reports an authentication failure but still reloads", async () => {
		const harness = createHarness({
			active: "default",
			setModelResult: false,
			readProfileDocument: {
				uiModelSelector: {
					profiles: {
						normal: { provider: "ollama", modelId: "gpt-5.6-sol", thinkingLevel: "high", contextWindow: 256000 },
					},
				},
			},
		});
		await harness.runProfileCommand("focused");

		expect(harness.setModel).toHaveBeenCalledOnce();
		expect(harness.notify).toHaveBeenCalledWith(
			"Could not apply the profile model: No configured authentication for ollama/gpt-5.6-sol.",
			"error",
		);
		expect(harness.notify).toHaveBeenCalledWith('Switched to profile "focused". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("uses the shared picker and puts profile actions at the bottom", async () => {
		const harness = createHarness({ active: "default" });
		harness.select.mockResolvedValue("  focused");
		await harness.runProfileCommand("");

		expect(harness.select).toHaveBeenCalledWith("Select settings profile", [
			"● default (current)",
			"  focused",
			"  Add profile",
			"  Delete profile",
		]);
		expect(harness.switchProfile).toHaveBeenCalledWith(harness.ctx.cwd, "focused");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("adds a profile by copying the session profile and activating it", async () => {
		const harness = createHarness({ active: "default" });
		harness.select.mockResolvedValue("  Add profile");
		harness.input.mockResolvedValue(" focused-copy ");
		await harness.runProfileCommand("");

		expect(harness.input).toHaveBeenCalledWith("New settings profile name", "profile-name");
		expect(harness.createProfile).toHaveBeenCalledWith(harness.ctx.cwd, "focused-copy", "default");
		expect(harness.appendEntry).toHaveBeenCalledWith("configProfiles", { active: "focused-copy" });
		expect(harness.notify).toHaveBeenCalledWith('Added profile "focused-copy". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("can add the first profile when the profile list is empty", async () => {
		const harness = createHarness({ profiles: [], active: "" });
		harness.select.mockResolvedValue("  Add profile");
		harness.input.mockResolvedValue("first");
		await harness.runProfileCommand("");

		expect(harness.select).toHaveBeenCalledWith("Select settings profile", ["  Add profile", "  Delete profile"]);
		expect(harness.createProfile).toHaveBeenCalledWith(harness.ctx.cwd, "first", undefined);
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("reports profile creation errors without reloading", async () => {
		const harness = createHarness({ active: "default", createError: new Error('Profile "focused" already exists.') });
		harness.select.mockResolvedValue("  Add profile");
		harness.input.mockResolvedValue("focused");
		await harness.runProfileCommand("");

		expect(harness.notify).toHaveBeenCalledWith(
			'Could not add settings profile: Profile "focused" already exists.',
			"error",
		);
		expect(harness.appendEntry).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("does not add a profile when the name prompt is cancelled", async () => {
		const harness = createHarness({ active: "default" });
		harness.select.mockResolvedValue("  Add profile");
		harness.input.mockResolvedValue(undefined);
		await harness.runProfileCommand("");

		expect(harness.createProfile).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("deletes an inactive profile after confirmation without reloading", async () => {
		const harness = createHarness({ profiles: ["default", "focused", "other"], active: "default" });
		harness.select
			.mockResolvedValueOnce("  Delete profile")
			.mockResolvedValueOnce("  other");
		harness.confirm.mockResolvedValue(true);
		await harness.runProfileCommand("");

		expect(harness.select).toHaveBeenNthCalledWith(2, "Delete settings profile", ["  focused", "  other"]);
		expect(harness.confirm).toHaveBeenCalledWith(
			'Delete settings profile "other"?',
			"This cannot be undone.",
		);
		expect(harness.deleteProfile).toHaveBeenCalledWith(harness.ctx.cwd, "other", { replaceMarker: false });
		expect(harness.notify).toHaveBeenCalledWith('Deleted profile "other".', "info");
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("does not delete a profile when confirmation is cancelled", async () => {
		const harness = createHarness({ profiles: ["default", "focused"], active: "default" });
		harness.select
			.mockResolvedValueOnce("  Delete profile")
			.mockResolvedValueOnce("  focused");
		harness.confirm.mockResolvedValue(false);
		await harness.runProfileCommand("");

		expect(harness.deleteProfile).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("reports when there are no deletable profiles", async () => {
		const harness = createHarness({ profiles: ["default"], active: "default" });
		harness.select.mockResolvedValue("  Delete profile");
		await harness.runProfileCommand("");

		expect(harness.notify).toHaveBeenCalledWith(
			"No profiles can be deleted. The default profile is kept as a fallback.",
			"warning",
		);
		expect(harness.confirm).not.toHaveBeenCalled();
		expect(harness.deleteProfile).not.toHaveBeenCalled();
	});

	it("reports profile deletion errors without reloading", async () => {
		const harness = createHarness({ profiles: ["default", "focused"], active: "default", deleteError: new Error("missing default") });
		harness.select
			.mockResolvedValueOnce("  Delete profile")
			.mockResolvedValueOnce("  focused");
		harness.confirm.mockResolvedValue(true);
		await harness.runProfileCommand("");

		expect(harness.notify).toHaveBeenCalledWith(
			"Could not delete settings profile: missing default",
			"error",
		);
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("deletes the session profile by switching to default and reloading", async () => {
		const harness = createHarness({ profiles: ["default", "focused"], active: "focused" });
		harness.select
			.mockResolvedValueOnce("  Delete profile")
			.mockResolvedValueOnce("● focused (current)");
		harness.confirm.mockResolvedValue(true);
		await harness.runProfileCommand("");

		expect(harness.deleteProfile).toHaveBeenCalledWith(harness.ctx.cwd, "focused", { replaceMarker: true });
		expect(harness.appendEntry).toHaveBeenCalledWith("configProfiles", { active: "default" });
		expect(harness.notify).toHaveBeenCalledWith('Deleted profile "focused". Switched to "default". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("omits default from the delete picker", async () => {
		const harness = createHarness({ profiles: ["default", "focused"], active: "default" });
		harness.select.mockResolvedValueOnce("  Delete profile").mockResolvedValueOnce(undefined);
		await harness.runProfileCommand("");

		expect(harness.select).toHaveBeenNthCalledWith(2, "Delete settings profile", ["  focused"]);
		expect(harness.deleteProfile).not.toHaveBeenCalled();
	});

	it("marks the session's remembered profile in the picker, not the marker", async () => {
		const harness = createHarness({
			active: "github",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		harness.select.mockResolvedValue("● focused (current)");
		await harness.runProfileCommand("");

		expect(harness.select).toHaveBeenCalledWith("Select settings profile", [
			"  default",
			"● focused (current)",
			"  Add profile",
			"  Delete profile",
		]);
		expect(harness.switchProfile).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("provides current filename completions", () => {
		const harness = createHarness({ profiles: ["default", "focused", "fast"] });
		const completions = harness.commands.get("profile").getArgumentCompletions("f");
		expect(completions).toEqual([
			{ value: "focused", label: "focused" },
			{ value: "fast", label: "fast" },
		]);
		expect(harness.commands.get("profile").getArgumentCompletions("missing")).toBeNull();
	});

	it("lists profiles and usage without prompting in non-interactive mode", async () => {
		const harness = createHarness({ active: "default" });
		const context = { ...harness.ctx, hasUI: false, mode: "print" };
		await harness.runProfileCommand("", context);
		expect(harness.output).toHaveBeenCalledWith(expect.stringContaining("Usage: /profile <name>"));
		expect(harness.notify).not.toHaveBeenCalled();
		expect(harness.switchProfile).not.toHaveBeenCalled();
	});

	it("stars the session's remembered profile in non-interactive listings", async () => {
		const harness = createHarness({
			active: "github",
			profiles: ["github", "focused"],
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		const context = { ...harness.ctx, hasUI: false, mode: "print" };
		await harness.runProfileCommand("", context);

		const message = harness.output.mock.calls[0][0] as string;
		expect(message).toContain("* focused");
		expect(message).toContain("- github");
	});

	it("does not install a settings.json watcher", async () => {
		const harness = createHarness({ active: "default" });
		await harness.emit("session_start", "startup");
		await harness.emit("session_start", "reload");
		// No watcher, timers, or synchronization: the profile file is the source of
		// truth and is only read at session boundaries.
		expect(harness.switchProfile).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("reports an already-active profile without applying or reloading", async () => {
		const harness = createHarness({ active: "default" });
		await harness.runProfileCommand("default");
		expect(harness.notify).toHaveBeenCalledWith('Profile "default" is already active.', "info");
		expect(harness.appendEntry).not.toHaveBeenCalled();
		expect(harness.readProfile).not.toHaveBeenCalled();
		expect(harness.setModel).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("keeps the captured session profile when the marker changes after startup", async () => {
		const harness = createHarness({ active: "focused" });
		await harness.emit("session_start", "startup");
		// Another session switches the marker after this session started. The
		// captured binding remains focused for this session.
		harness.writeMarker("github");
		harness.notify.mockClear();
		await harness.commands.get("profile").handler("focused", harness.ctx);

		expect(harness.notify).toHaveBeenCalledWith('Profile "focused" is already active.', "info");
		expect(harness.switchProfile).not.toHaveBeenCalled();
	});

	it("treats the session's own profile as already active even when the marker names another", async () => {
		const harness = createHarness({
			active: "github",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		await harness.runProfileCommand("focused");

		expect(harness.notify).toHaveBeenCalledWith('Profile "focused" is already active.', "info");
		expect(harness.switchProfile).not.toHaveBeenCalled();
		expect(harness.appendEntry).not.toHaveBeenCalled();
		expect(harness.readProfile).not.toHaveBeenCalled();
		expect(harness.setModel).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("rebinds the session when switching to the marker's profile with a differing entry", async () => {
		const harness = createHarness({
			active: "github",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
		});
		await harness.runProfileCommand("github");

		expect(harness.switchProfile).toHaveBeenCalledWith(harness.ctx.cwd, "github");
		expect(harness.appendEntry).toHaveBeenCalledWith("configProfiles", { active: "github" });
		expect(harness.notify).toHaveBeenCalledWith('Switched to profile "github". Reloading…', "info");
		expect(harness.reload).toHaveBeenCalledOnce();
	});

	it("reports failed switches without applying or reloading", async () => {
		const harness = createHarness({ switchError: new Error("broken destination") });
		await harness.runProfileCommand("focused");
		expect(harness.notify).toHaveBeenCalledWith(
			"Could not switch settings profile: broken destination",
			"error",
		);
		expect(harness.appendEntry).not.toHaveBeenCalled();
		expect(harness.readProfile).not.toHaveBeenCalled();
		expect(harness.setModel).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});
});

describe("profile model editor", () => {
	const keybindings = {
		matches: (data: string, id: string) => ({ k: "tui.select.up", j: "tui.select.down" } as Record<string, string>)[data] === id,
		getKeys: () => [],
	};

	/** Drive the TUI profile list: press each key in order on the rendered component. */
	function pressInProfileList(harness: ReturnType<typeof createHarness>, keys: string[]) {
		(harness.ctx.ui as any).custom = vi.fn((builder: any) => new Promise((resolve) => {
			const component = builder({ requestRender: vi.fn() }, { fg: (_color: string, text: string) => text }, keybindings, resolve);
			for (const key of keys) component.handleInput(key);
		}));
	}

	function declareTestSlot(document: Record<string, unknown>) {
		const edit = vi.fn(async () => {
			document.edited = true;
		});
		declareProfileModelSlot({
			id: "test-slot",
			label: "Test",
			order: 0,
			describe: (current) => (current.edited ? "edited" : "original"),
			edit,
		});
		return edit;
	}

	afterEach(() => selectScreen.pick.mockReset());

	it("opens the editor with e, saves the edit, and reloads once for the session profile", async () => {
		const document: Record<string, unknown> = {};
		const harness = createHarness({
			active: "focused",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
			readProfileDocument: document,
		});
		const edit = declareTestSlot(document);
		pressInProfileList(harness, ["e"]);
		selectScreen.pick.mockResolvedValueOnce("test-slot").mockResolvedValueOnce(undefined);

		await harness.runProfileCommand("");

		const firstScreen = selectScreen.pick.mock.calls[0]?.[1];
		expect(firstScreen.title).toBe('Edit profile "focused"');
		expect(firstScreen.items).toContainEqual({ value: "test-slot", label: "Test", description: "original" });
		expect(edit).toHaveBeenCalledWith(harness.ctx, harness.store.profilePath("focused"));
		expect(selectScreen.pick.mock.calls[1]?.[1].items).toContainEqual({ value: "test-slot", label: "Test", description: "edited" });
		expect(harness.switchProfile).not.toHaveBeenCalled();
		expect(harness.reload).toHaveBeenCalledTimes(1);
		expect(harness.notify).toHaveBeenCalledWith('Saved profile "focused". Reloading…', "info");
	});

	it("edits another profile without reloading the session", async () => {
		const document: Record<string, unknown> = {};
		const harness = createHarness({
			active: "focused",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
			readProfileDocument: document,
		});
		const edit = declareTestSlot(document);
		pressInProfileList(harness, ["k", "e"]);
		selectScreen.pick.mockResolvedValueOnce("test-slot").mockResolvedValueOnce(undefined);

		await harness.runProfileCommand("");

		expect(edit).toHaveBeenCalledWith(harness.ctx, harness.store.profilePath("default"));
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("does not reload when the editor closes without changes", async () => {
		const harness = createHarness({
			active: "focused",
			branchEntries: [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
			readProfileDocument: {},
		});
		declareTestSlot({});
		pressInProfileList(harness, ["e"]);
		selectScreen.pick.mockResolvedValueOnce(undefined);

		await harness.runProfileCommand("");

		expect(selectScreen.pick).toHaveBeenCalledTimes(1);
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("ignores e on the add and delete rows", async () => {
		const harness = createHarness({ active: "default", profiles: ["default"] });
		declareTestSlot({});
		// Cursor starts on "default"; move to "Add profile" and press e, then
		// leave the list with the j/k keys only (no confirm) so it never resolves.
		let resolved = false;
		(harness.ctx.ui as any).custom = vi.fn((builder: any) => new Promise((resolve) => {
			const component = builder({ requestRender: vi.fn() }, { fg: (_color: string, text: string) => text }, keybindings, (value: unknown) => {
				resolved = true;
				resolve(value);
			});
			component.handleInput("j");
			component.handleInput("e");
			expect(resolved).toBe(false);
			component.handleInput("k");
			component.handleInput("e");
		}));
		selectScreen.pick.mockResolvedValueOnce(undefined);

		await harness.runProfileCommand("");

		expect(selectScreen.pick.mock.calls[0]?.[1].title).toBe('Edit profile "default"');
	});
});
