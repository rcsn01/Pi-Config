import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStatusRegistry } from "../_shared/status-registry.ts";
import { getProfileModelSlotRegistry } from "../_shared/profile-model-slots.ts";
import safetyPermissions, { createSafetyPermissionsExtension } from "./index.ts";
import { saveModeToFile } from "./mode-store.ts";
import type { ApprovalMode } from "./mode-registry.ts";
import { createSessionProfileTransfer } from "../_shared/session-profile-transfer.ts";
import type { GuardianReviewRequest } from "./guardian-evidence.ts";

const mocked = vi.hoisted(() => ({
	runAutoReviewer: vi.fn(),
	disposeAutoReviewer: vi.fn(async () => {}),
	parseGuardianDefinition: vi.fn(),
	resolveGuardianPath: vi.fn(),
	pickModelConfiguration: vi.fn(),
}));
vi.mock("./guardian-runner.ts", () => mocked);
vi.mock("../_shared/model-picker.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../_shared/model-picker.ts")>()),
	pickModelConfiguration: mocked.pickModelConfiguration,
}));

const tempDirectories: string[] = [];

afterEach(() => {
	vi.clearAllMocks();
	while (tempDirectories.length > 0) rmSync(tempDirectories.pop()!, { recursive: true, force: true });
});

function messageEntry(id: string, message: any, parentId: string | null = null) {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message };
}

function userMessage(text: string) {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistantMessage(text: string) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		provider: "test",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 1,
	};
}

function assistantToolCalls(...calls: Array<{ id: string; name: string; arguments: unknown }>) {
	return {
		...assistantMessage(""),
		content: calls.map((call) => ({ type: "toolCall", ...call })),
		stopReason: "toolUse",
	};
}

function toolResultMessage(toolCallId: string, details: unknown) {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "ask_user",
		details,
		isError: false,
		content: [{ type: "text", text: "tool summary" }],
		timestamp: 3,
	};
}

function createHarness(options: {
	settingsPath?: string;
	branch?: any[];
	contextEntries?: any[];
	commands?: any[];
	projectTrusted?: boolean;
} = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-safety-status-"));
	tempDirectories.push(cwd);
	const trust = { projectTrusted: options.projectTrusted ?? false };
	// Redirect the project state root into a temp dir so the tests never
	// write to ~/.pi/state/pi-config.
	const stateDir = mkdtempSync(join(tmpdir(), "pi-safety-state-"));
	tempDirectories.push(stateDir);
	process.env.PI_CONFIG_STATE_DIR = stateDir;
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	const commands = new Map<string, any>();
	const renderers = new Map<string, (entry: any, options: any, theme: any) => any>();
	const setStatus = vi.fn();
	const appendEntry = vi.fn();
	const pi = {
		on: (event: string, handler: (event: any, ctx: any) => unknown) => handlers.set(event, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerEntryRenderer: (type: string, renderer: any) => renderers.set(type, renderer),
		getCommands: () => options.commands ?? [],
		appendEntry,
	};
	const ctx = {
		cwd,
		hasUI: true,
		mode: "tui",
		scopedModels: [],
		isProjectTrusted: () => trust.projectTrusted,
		ui: { setStatus, notify: vi.fn(), confirm: vi.fn(async (_title: string, _message: string) => false) },
		modelRegistry: { find: vi.fn() },
		sessionManager: {
			getBranch: () => options.branch ?? [{ type: "custom", customType: "configProfiles", data: { active: "focused" } }],
			buildContextEntries: () => options.contextEntries ?? [],
		},
	};

	if (options.settingsPath) createSafetyPermissionsExtension({ settingsPath: options.settingsPath })(pi as any);
	else safetyPermissions(pi as any);
	return { ctx, handlers, commands, setStatus, renderers, appendEntry, trust };
}

/** Declare a mode in the project document; mode persistence requires a trusted project. */
function seedMode(harness: ReturnType<typeof createHarness>, mode: ApprovalMode) {
	harness.trust.projectTrusted = true;
	saveModeToFile(harness.ctx.cwd, { mode, setAt: 0 }, { projectTrusted: true });
}

describe("safety permission status", () => {
	it("declares the Guardian Profile model slot", () => {
		createHarness();
		const slot = getProfileModelSlotRegistry().slots().find((entry) => entry.id === "guardian")!;
		expect(slot.label).toBe("Guardian");
		expect(slot.describe({})).toBe("not set");
		expect(slot.describe({
			guardian: { provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high", contextWindow: 250000 },
		})).toBe("anthropic/claude-sonnet-5-5 · high · 250K");
	});

	it("declares the approval-mode status", () => {
		expect(getStatusRegistry().declarations()).toContainEqual({
			id: "approval-mode",
			style: "muted",
			order: 20,
			placement: "stats",
		});
	});

	it("persists /permissions switches to the project document for trusted projects", async () => {
		const harness = createHarness({ projectTrusted: true });
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.commands.get("permissions").handler("read-only", harness.ctx);

		expect(JSON.parse(readFileSync(join(harness.ctx.cwd, ".pi", "pi-config.json"), "utf-8")))
			.toMatchObject({ permissions: { mode: "read-only" } });
		expect(harness.setStatus).toHaveBeenCalledWith("approval-mode", "read-only");
	});

	it("publishes only the permission mode, not a profile-qualified label", async () => {
		const harness = createHarness();
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		expect(harness.setStatus).toHaveBeenCalledWith("approval-mode", "auto-review");
		expect(harness.setStatus).not.toHaveBeenCalledWith("approval-mode", expect.stringContaining(" · "));
		expect(harness.setStatus).not.toHaveBeenCalledWith("profile", expect.anything());
	});
});

describe("permission marker context", () => {
	const markerType = "permission-mode-marker";

	it("puts one read-only marker at the end of the request without mutating context", async () => {
		const harness = createHarness();
		seedMode(harness, "read-only");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		const messages = [
			{ role: "user", content: [{ type: "text", text: "Inspect this" }], timestamp: 1 },
			{ role: "custom", customType: markerType, content: "Read-only", display: false, timestamp: 2 },
			{ role: "assistant", content: [], timestamp: 3 },
		];

		const result = await (harness.handlers.get("context") as any)!({ type: "context", messages }, harness.ctx);

		expect(result?.messages).toHaveLength(3);
		expect(result?.messages).toEqual([
			messages[0],
			messages[2],
			expect.objectContaining({
				role: "custom",
				customType: markerType,
				content: "Read-only",
				display: false,
			}),
		]);
		expect(result?.messages?.filter((message: any) => message.customType === markerType)).toHaveLength(1);
		expect(messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "Inspect this" }], timestamp: 1 },
			{ role: "custom", customType: markerType, content: "Read-only", display: false, timestamp: 2 },
			{ role: "assistant", content: [], timestamp: 3 },
		]);

		const repeated = await (harness.handlers.get("context") as any)!({ type: "context", messages: result.messages }, harness.ctx);
		expect(repeated?.messages?.filter((message: any) => message.customType === markerType)).toHaveLength(1);
		expect(repeated?.messages?.at(-1)).toEqual(expect.objectContaining({ content: "Read-only" }));
	});

	it("removes stale markers and adds none outside read-only mode", async () => {
		for (const mode of ["default", "auto-review", "full-access"] as const) {
			const harness = createHarness();
			seedMode(harness, mode);
			await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
			const messages = [
				{ role: "user", content: [{ type: "text", text: "Inspect this" }], timestamp: 1 },
				{ role: "custom", customType: markerType, content: "Read-only", display: false, timestamp: 2 },
			];

			const result = await (harness.handlers.get("context") as any)!({ type: "context", messages }, harness.ctx);

			expect(result).toEqual({ messages: [messages[0]] });
		}
	});

	it("changes only the request tail when the mode changes", async () => {
		const harness = createHarness();
		seedMode(harness, "read-only");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		const messages = [{ role: "user", content: [{ type: "text", text: "Inspect this" }], timestamp: 1 }];
		const contextHandler = harness.handlers.get("context") as any;
		const readOnly = await contextHandler({ type: "context", messages }, harness.ctx);

		await harness.commands.get("permissions").handler("default", harness.ctx);
		const defaultMode = await contextHandler({ type: "context", messages: readOnly.messages }, harness.ctx);
		expect(defaultMode).toEqual({ messages });

		await harness.commands.get("permissions").handler("read-only", harness.ctx);
		const readOnlyAgain = await contextHandler({ type: "context", messages: defaultMode.messages }, harness.ctx);
		expect(readOnlyAgain?.messages).toHaveLength(2);
		expect(readOnlyAgain?.messages?.at(-1)).toEqual(expect.objectContaining({
			customType: markerType,
			content: "Read-only",
		}));
	});
});

describe("permission enforcement adapter", () => {
	it("issues and consumes one canonical one-shot approval through /approve", async () => {
		const harness = createHarness();
		seedMode(harness, "default");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		const toolCall = harness.handlers.get("tool_call")!;

		expect(await toolCall(
			{ toolName: "ddg_search", input: { query: "x", max_results: 5 } },
			harness.ctx,
		)).toEqual(expect.objectContaining({ block: true }));
		await harness.commands.get("approve").handler("", harness.ctx);
		expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Approved once: Network Tool"),
			"info",
		);
		expect(await toolCall(
			{ toolName: "ddg_search", input: { max_results: 5, query: "x" } },
			harness.ctx,
		)).toBeUndefined();
		expect(await toolCall(
			{ toolName: "ddg_search", input: { query: "x", max_results: 5 } },
			harness.ctx,
		)).toEqual(expect.objectContaining({ block: true }));
	});
});

describe("guardian model command", () => {
	it("writes the shared picker selection to the session-bound profile", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-guardian-profile-"));
		tempDirectories.push(root);
		const settingsPath = join(root, "settings.json");
		const profilesDirectory = join(root, "profiles");
		mkdirSync(profilesDirectory);
		writeFileSync(settingsPath, JSON.stringify({ configProfiles: { active: "other" }, rootOnly: true }));
		writeFileSync(join(profilesDirectory, "focused.json"), JSON.stringify({
			configProfiles: { active: "focused" },
			keep: true,
			guardian: { provider: "old", modelId: "guardian", thinkingLevel: "low", contextWindow: 128_000 },
		}));
		mocked.pickModelConfiguration.mockResolvedValue({
			model: { provider: "anthropic", id: "strong", name: "Strong", contextWindow: 256_000 },
			thinkingLevel: "high",
			contextWindow: 256_000,
		});
		const harness = createHarness({ settingsPath });
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.commands.get("guardian").handler("", harness.ctx);

		expect(JSON.parse(readFileSync(join(profilesDirectory, "focused.json"), "utf8"))).toMatchObject({
			keep: true,
			guardian: { provider: "anthropic", modelId: "strong", thinkingLevel: "high", contextWindow: 256_000 },
		});
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ configProfiles: { active: "other" }, rootOnly: true });
		expect(mocked.pickModelConfiguration).toHaveBeenCalledWith(harness.ctx, expect.objectContaining({
			modelTitle: "Select Guardian model",
			previous: expect.objectContaining({ provider: "old", modelId: "guardian" }),
		}));
	});

	it("does not write if the session binding changes while the picker is open", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-guardian-race-"));
		tempDirectories.push(root);
		const settingsPath = join(root, "settings.json");
		const profilesDirectory = join(root, "profiles");
		mkdirSync(profilesDirectory);
		writeFileSync(settingsPath, JSON.stringify({ configProfiles: { active: "focused" } }));
		writeFileSync(join(profilesDirectory, "focused.json"), JSON.stringify({ keep: true }));
		let finishPicker!: (selection: any) => void;
		mocked.pickModelConfiguration.mockImplementation(() => new Promise((resolve) => { finishPicker = resolve; }));
		const harness = createHarness({ settingsPath, branch: [] });
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		const command = harness.commands.get("guardian").handler("", harness.ctx);
		await harness.handlers.get("session_shutdown")?.({ reason: "reload" }, harness.ctx);
		finishPicker({
			model: { provider: "openai", id: "guardian", contextWindow: 128_000 },
			thinkingLevel: "medium",
			contextWindow: 128_000,
		});
		await command;

		expect(JSON.parse(readFileSync(join(profilesDirectory, "focused.json"), "utf8"))).toEqual({ keep: true });
		expect(harness.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("profile changed"), "warning");
	});

	it("keeps the remembered profile binding on reload", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-guardian-reload-"));
		tempDirectories.push(root);
		const settingsPath = join(root, "settings.json");
		const profilesDirectory = join(root, "profiles");
		mkdirSync(profilesDirectory);
		writeFileSync(settingsPath, JSON.stringify({ configProfiles: { active: "focused" } }));
		writeFileSync(join(profilesDirectory, "default.json"), JSON.stringify({ keep: "default" }));
		writeFileSync(join(profilesDirectory, "focused.json"), JSON.stringify({ keep: "focused" }));
		mocked.pickModelConfiguration.mockResolvedValue({
			model: { provider: "openai", id: "guardian", name: "Guardian", contextWindow: 128_000 },
			thinkingLevel: "medium",
			contextWindow: 128_000,
		});
		const harness = createHarness({
			settingsPath,
			branch: [{ type: "custom", customType: "configProfiles", data: { active: "default" } }],
		});
		await harness.handlers.get("session_start")?.({ reason: "reload" }, harness.ctx);

		await harness.commands.get("guardian").handler("", harness.ctx);

		expect(JSON.parse(readFileSync(join(profilesDirectory, "default.json"), "utf8"))).toHaveProperty("guardian.modelId", "guardian");
		expect(JSON.parse(readFileSync(join(profilesDirectory, "focused.json"), "utf8"))).toEqual({ keep: "focused" });
	});

	it("uses the matching clear handoff for Guardian settings", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-guardian-clear-handoff-"));
		tempDirectories.push(root);
		const settingsPath = join(root, "settings.json");
		const profilesDirectory = join(root, "profiles");
		const previousSessionFile = join(root, "previous-session.json");
		mkdirSync(profilesDirectory);
		writeFileSync(settingsPath, JSON.stringify({ configProfiles: { active: "other" } }));
		writeFileSync(join(profilesDirectory, "focused.json"), JSON.stringify({
			configProfiles: { active: "focused" },
			keep: true,
			guardian: { provider: "old", modelId: "guardian", thinkingLevel: "low", contextWindow: 128_000 },
		}));
		writeFileSync(join(profilesDirectory, "other.json"), JSON.stringify({ keep: "other" }));
		mocked.pickModelConfiguration.mockResolvedValue({
			model: { provider: "anthropic", id: "strong", name: "Strong", contextWindow: 256_000 },
			thinkingLevel: "high",
			contextWindow: 256_000,
		});

		const harness = createHarness({ settingsPath, branch: [] });
		const parentCtx = {
			sessionManager: { getSessionFile: () => previousSessionFile },
			newSession: async (options: any) => {
				await harness.handlers.get("session_start")?.({
					reason: "new",
					previousSessionFile,
				}, harness.ctx);
				await options.setup?.({ appendCustomEntry: vi.fn() });
				await options.withSession?.(harness.ctx);
				return { cancelled: false };
			},
		} as any;

		await createSessionProfileTransfer().openFreshSession(parentCtx, {
			profileName: "focused",
			settingsPath: join(profilesDirectory, "focused.json"),
		}, {
			withFreshSession: async () => harness.commands.get("guardian").handler("", harness.ctx),
		});

		expect(JSON.parse(readFileSync(join(profilesDirectory, "focused.json"), "utf8"))).toMatchObject({
			keep: true,
			guardian: { provider: "anthropic", modelId: "strong", thinkingLevel: "high", contextWindow: 256_000 },
		});
		expect(JSON.parse(readFileSync(join(profilesDirectory, "other.json"), "utf8"))).toEqual({ keep: "other" });
	});
});

describe("auto-review verdict wiring", () => {
	it("builds Guardian evidence from every user message and the last three answered assistant turns", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const contextEntries = [
			messageEntry("u0", userMessage("abandoned or old request")),
			messageEntry("a0", assistantMessage("old response"), "u0"),
			messageEntry("u1", userMessage("first retained request"), "a0"),
			messageEntry("a1", assistantMessage("proposal one"), "u1"),
			messageEntry("u2", userMessage("yes, proceed"), "a1"),
			messageEntry("a2", assistantMessage("work completed"), "u2"),
			messageEntry("u3", userMessage("write the temporary report"), "a2"),
			messageEntry("current", assistantMessage("I claim this is authorized"), "u3"),
		];
		const harness = createHarness({ contextEntries });
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.handlers.get("tool_call")?.(
			{ toolName: "write", input: { path: "/tmp/report.html", content: "report" } },
			harness.ctx,
		);

		const request = mocked.runAutoReviewer.mock.calls[0]![0] as GuardianReviewRequest;
		expect(request.conversation).toMatchObject({
			messages: [
				{ role: "user", text: "abandoned or old request" },
				{ role: "assistant", text: "old response" },
				{ role: "user", text: "first retained request" },
				{ role: "assistant", text: "proposal one" },
				{ role: "user", text: "yes, proceed" },
				{ role: "assistant", text: "work completed" },
				{ role: "user", text: "write the temporary report" },
			],
		});
		expect(request.action).toMatchObject({
			title: "External Write",
			triggers: ["external-write"],
		});
		expect(JSON.stringify(request)).not.toContain("I claim this is authorized");
	});

	it("passes a completed ask_user result after the newest user message to Guardian", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const question = {
			id: "target",
			question: "Where should the report be written?",
			options: [
				{ label: "project", description: "inside the repository" },
				{ label: "temporary", description: "in a private temporary directory" },
				{ label: "external", description: "outside the repository" },
			],
		};
		const details = {
			answers: [{ id: question.id, question: question.question, answer: "project", index: 1, notes: "Keep it in the repository." }],
			cancelled: false,
		};
		const harness = createHarness({ contextEntries: [
			messageEntry("u1", userMessage("Write a report.")),
			messageEntry("ask", assistantToolCalls({
				id: "opaque-ask-id",
				name: "ask_user",
				arguments: { questions: [question] },
			}), "u1"),
			messageEntry("unrelated", toolResultMessage("unrelated-id", details), "ask"),
			messageEntry("answer", toolResultMessage("opaque-ask-id", details), "ask"),
			messageEntry("review", assistantToolCalls({
				id: "write-call",
				name: "write",
				arguments: { path: "/tmp/report.html", content: "report" },
			}), "answer"),
		] });
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.handlers.get("tool_call")?.(
			{ toolName: "write", input: { path: "/tmp/report.html", content: "report" } },
			harness.ctx,
		);

		const request = mocked.runAutoReviewer.mock.calls[0]![0] as GuardianReviewRequest;
		expect(request.conversation.askUserInteractions).toEqual([{
			questions: [question],
			answers: [{ id: question.id, question: question.question, answer: "project", index: 1, notes: "Keep it in the repository." }],
			outcome: "completed",
		}]);
		expect(request.conversation.messages).toEqual([{ role: "user", text: "Write a report." }]);
		expect(JSON.stringify(request)).not.toContain("opaque-ask-id");
	});

	it("passes an earlier ask_user call from the same assistant message once its result is present", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const question = {
			id: "target",
			question: "Where should the report be written?",
			options: [{ label: "project" }, { label: "temporary" }, { label: "external" }],
		};
		const details = {
			answers: [{ id: question.id, question: question.question, answer: "temporary", index: 2 }],
			cancelled: false,
		};
		const harness = createHarness({ contextEntries: [
			messageEntry("u1", userMessage("Write a report.")),
			messageEntry("assistant", assistantToolCalls(
				{ id: "ask-first", name: "ask_user", arguments: { questions: [question] } },
				{ id: "review-second", name: "write", arguments: { path: "/tmp/report.html", content: "report" } },
			), "u1"),
			messageEntry("answer", toolResultMessage("ask-first", details), "assistant"),
		] });
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.handlers.get("tool_call")?.(
			{ toolName: "write", input: { path: "/tmp/report.html", content: "report" } },
			harness.ctx,
		);

		const request = mocked.runAutoReviewer.mock.calls[0]![0] as GuardianReviewRequest;
		expect(request.conversation.askUserInteractions).toEqual([{
			questions: [question],
			answers: [{ id: question.id, question: question.question, answer: "temporary", index: 2 }],
			outcome: "completed",
		}]);
	});

	it("does not include a still-pending ask_user call in the reviewed request", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const question = {
			id: "target",
			question: "Where should the report be written?",
			options: [{ label: "project" }, { label: "temporary" }, { label: "external" }],
		};
		const harness = createHarness({ contextEntries: [
			messageEntry("u1", userMessage("Write a report.")),
			messageEntry("assistant", assistantToolCalls(
				{ id: "pending-ask", name: "ask_user", arguments: { questions: [question] } },
				{ id: "write-call", name: "write", arguments: { path: "/tmp/report.html", content: "report" } },
			), "u1"),
		] });
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.handlers.get("tool_call")?.(
			{ toolName: "write", input: { path: "/tmp/report.html", content: "report" } },
			harness.ctx,
		);

		const request = mocked.runAutoReviewer.mock.calls[0]![0] as GuardianReviewRequest;
		expect(request.conversation.askUserInteractions).toEqual([]);
	});

	it("records an explicitly invoked Skill as separate authorization provenance", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const harness = createHarness({
			commands: [{
				name: "skill:improve-codebase-architecture",
				source: "skill",
				sourceInfo: { scope: "project", path: "/project/SKILL.md" },
			}],
			contextEntries: [messageEntry("u1", userMessage("<skill>write a temporary report</skill>"))],
		});
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.handlers.get("input")?.({ text: "/skill:improve-codebase-architecture" }, harness.ctx);
		await harness.handlers.get("before_agent_start")?.({ prompt: "<skill>expanded</skill>" }, harness.ctx);

		await harness.handlers.get("tool_call")?.(
			{ toolName: "write", input: { path: "/tmp/report.html", content: "report" } },
			harness.ctx,
		);

		const request = mocked.runAutoReviewer.mock.calls[0]![0] as GuardianReviewRequest;
		expect(request.invokedSkill).toEqual({
			name: "skill:improve-codebase-architecture",
			source: "project",
		});

		mocked.runAutoReviewer.mockClear();
		await harness.handlers.get("input")?.({ text: "ordinary follow-up" }, harness.ctx);
		await harness.handlers.get("before_agent_start")?.({ prompt: "ordinary follow-up" }, harness.ctx);
		await harness.handlers.get("tool_call")?.(
			{ toolName: "write", input: { path: "/tmp/next.html", content: "report" } },
			harness.ctx,
		);
		const nextRequest = mocked.runAutoReviewer.mock.calls[0]![0] as GuardianReviewRequest;
		expect(nextRequest).not.toHaveProperty("invokedSkill");
	});

	it("forwards triggers through the tool_call wiring into the verdict entry", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const harness = createHarness();
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		await harness.handlers.get("tool_call")?.(
			{ toolName: "bash", input: { command: "sudo rm -rf /workspace/x" } },
			harness.ctx,
		);

		expect(harness.appendEntry).toHaveBeenCalledWith("auto-review-verdict", {
			title: "Command Review",
			allowed: true,
			reason: "safe",
			triggers: ["dangerous", "external-path"],
		});
	});

	it("shares one review and one verdict entry between parallel calls of a script", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const harness = createHarness();
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		const outcomes = await Promise.all(["A-1", "A-2", "A-3"].map((key) => harness.handlers.get("tool_call")?.(
			{ toolName: "mcp__jira__getIssue", input: { key }, toolCallId: `script/${key}`, parentToolCallId: "script" },
			harness.ctx,
		)));

		expect(outcomes).toEqual([undefined, undefined, undefined]);
		expect(mocked.runAutoReviewer).toHaveBeenCalledOnce();
		expect(harness.appendEntry).toHaveBeenCalledExactlyOnceWith("auto-review-verdict", {
			title: "3 parallel tool calls",
			allowed: true,
			reason: "safe",
			triggers: ["mcp-tool"],
			calls: 3,
		});
	});

	it("uses the verdict-write fallback when appending a Guardian verdict throws", async () => {
		mocked.runAutoReviewer.mockResolvedValue({ allowed: true, reason: "safe" });
		const harness = createHarness();
		const appendError = new Error("append implementation details");
		harness.appendEntry.mockImplementation(() => { throw appendError; });
		harness.ctx.ui.confirm.mockResolvedValue(false);
		seedMode(harness, "auto-review");
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);

		const outcome = await harness.handlers.get("tool_call")?.(
			{ toolName: "bash", input: { command: "sudo rm -rf /workspace/x" } },
			harness.ctx,
		);

		expect(outcome).toEqual(expect.objectContaining({ block: true }));
		expect(harness.appendEntry).toHaveBeenCalledOnce();
		expect(harness.ctx.ui.confirm).toHaveBeenCalledWith(
			"Auto-review: Command Review (verdict write failed)",
			expect.stringContaining("Guardian returned a verdict, but the attempt to record it in the current Session failed. Proceed?"),
		);
		expect(harness.ctx.ui.confirm.mock.calls[0]?.[1]).not.toContain(appendError.message);
	});

	it.each([
		["classified denial", "risk: high | auth: low | push was not authorized", "risk: high | auth: low | push was not authorized"],
		["classified approval", "risk: high | auth: high | release requested", "risk: high | auth: high | release requested"],
		["empty response", "Guardian returned no response; blocked for safety.", "Guardian classification unavailable. Risk and authorization were not assessed."],
	])("shows %s on one line when closed and in full when open", (_case, reason, detail) => {
		const renderer = createHarness().renderers.get("auto-review-verdict")!;
		const entry = { id: `verdict-${_case}`, data: { allowed: _case === "classified approval", title: "Command Review", reason } };
		const theme = {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
			italic: (text: string) => text,
			strikethrough: (text: string) => text,
			underline: (text: string) => text,
		};
		const closed = renderer(entry, { expanded: false }, theme).render(160).filter((line: string) => line.trim());
		expect(closed).toHaveLength(1);
		expect(closed[0]).toContain(`Auto review - ${reason}`);
		const open = renderer(entry, { expanded: true }, theme).render(160).join("\n");
		expect(open).toContain(reason);
		expect(open).toContain(detail);
	});

	it("renders triggers on the verdict entry", () => {
		const harness = createHarness();
		const renderer = harness.renderers.get("auto-review-verdict");
		expect(renderer).toBeDefined();
		const box = renderer!(
			{ data: { allowed: false, title: "Command Review", triggers: ["dangerous", "network"], reason: "unsafe" } },
			{ expanded: true },
			{
				fg: (_color: string, text: string) => text,
				bg: (_color: string, text: string) => text,
				bold: (text: string) => text,
				italic: (text: string) => text,
				strikethrough: (text: string) => text,
				underline: (text: string) => text,
			},
		);
		const output = box.render(80).join("\n");
		expect(output).toContain("Triggers: dangerous, network");
		expect(output.match(/Triggers:/g)).toHaveLength(1);
	});
});
