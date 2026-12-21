import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	contextWindowChoices,
	findExactModel,
	formatTokenCount,
	listSelectableModels,
	modelKey,
} from "../_shared/model-picker.ts";
import { THINKING_DESCRIPTIONS } from "../_shared/model-thinking.ts";
import { resolveModelReference } from "../_shared/model-reference.ts";
import { resolveModelContext } from "../_shared/model-selection.ts";
import { pickSelectScreen, type SelectScreenItem } from "../_shared/select-screen.ts";
import type { AgentConfig } from "../_shared/subagent-service.ts";
import { agentRegistry, type AgentRegistry } from "./agent-registry.ts";
import {
	getDefaultSubagentConfig,
	normalizeThinkingLevel,
	parseSubagentAssignmentEdit,
	parseSubagentContextEdit,
	parseSubagentModelEdit,
	parseSubagentThinkingEdit,
	resolveSubagentAssignmentTarget,
	splitModelThinkingSetting,
	subagentModelPickerValue,
	subagentStoredModelSetting,
	subagentThinkingPickerValue,
	THINKING_LEVELS,
	type AssignmentSelectionTarget,
	type ExtensionConfig,
	type ResolvedSubagentAssignmentSelection,
	type SubagentAssignmentEdit,
	type SubagentConfigStore,
	type SubagentThinkingLevel,
} from "./config.ts";
import { formatContextWindow } from "./formatting.ts";
import {
	createSubagentChildExecution,
	formatChildToolDiagnostic,
	type SubagentChildExecution,
} from "./child-execution.ts";
import { DEFAULT_MAX_CONCURRENCY } from "./subagent-execution.ts";

import type { SubagentRunControl } from "./session-execution.ts";
import { formatRunReports } from "./run-tools.ts";

export interface ModelCommandDependencies {
	runs?: Pick<SubagentRunControl, "list" | "cancel">;
	registry?: AgentRegistry;
	config?: SubagentConfigStore;
	childExecution?: Pick<SubagentChildExecution, "inspectTools">;
	pickScreen?: typeof pickSelectScreen;
}

export function createSubagentsCommand(dependencies: ModelCommandDependencies = {}) {
	const registry = dependencies.registry ?? agentRegistry;
	const configStore = dependencies.config ?? getDefaultSubagentConfig();
	const childExecution = dependencies.childExecution ?? createSubagentChildExecution();
	const pickScreen = dependencies.pickScreen ?? pickSelectScreen;
	const SUBAGENT_MODEL_USAGE = [
		"Usage:",
		"  /subagents",
		"  /subagents status",
		"  /subagents models",
		"  /subagents model",
		"  /subagents model all <main|provider/model>",
		"  /subagents model <agent> <main|provider/model|inherit>",
		`  /subagents thinking all <${["default", ...THINKING_LEVELS].join("|")}>`,
		`  /subagents thinking <agent> <${["inherit", ...THINKING_LEVELS].join("|")}>`,
		"  /subagents context all <default|tokens>",
		"  /subagents context <agent> <inherit|tokens>",
		"Tokens accept k and m suffixes, such as 200k or 1m.",
	].join("\n");

	function requireKnownTarget(
		target: string,
		availableAgents: AgentConfig[],
		ctx: ExtensionContext,
	): AssignmentSelectionTarget | undefined {
		try {
			return resolveSubagentAssignmentTarget(target, availableAgents);
		} catch (error) {
			ctx.ui.notify(`${error instanceof Error ? error.message : String(error)}\n\n${SUBAGENT_MODEL_USAGE}`, "error");
			return undefined;
		}
	}

	function contextDisplay(contextWindow: number | undefined): string {
		return contextWindow === undefined ? "Pi default" : formatTokenCount(contextWindow);
	}

	function modelDisplay(setting: string, resolved: string): string {
		return setting === resolved ? resolved : `${setting} → ${resolved}`;
	}

	function thinkingDisplay(level: SubagentThinkingLevel | undefined): string {
		return level ?? "Pi default";
	}

	/** Wire one command target to the assignment module's selection seam. */
	function targetSelection(
		target: string,
		availableAgents: AgentConfig[],
		options: { snapshot: ExtensionConfig; edit?: SubagentAssignmentEdit },
	): ResolvedSubagentAssignmentSelection {
		return configStore.resolveAssignmentSelection({
			...resolveSubagentAssignmentTarget(target, availableAgents),
			...options,
		});
	}

	function statusLines(availableAgents: AgentConfig[]): string[] {
		const config = configStore.load();
		const lines = [
			"Subagents status:",
			`Max concurrency: ${config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY}`,
			`Main model: ${configStore.resolveMainModel()}`,
			"",
			"Agents:",
		];
		for (const agent of availableAgents) {
			const missing = childExecution.inspectTools(agent.tools).map(formatChildToolDiagnostic);
			const { assignment } = targetSelection(agent.name, availableAgents, { snapshot: config });
			lines.push(`- ${agent.name}: ${agent.description || "(no description)"}`);
			lines.push(`  model: ${modelDisplay(assignment.modelSetting, assignment.launch.model)}`);
			lines.push(`  thinking: ${thinkingDisplay(assignment.launch.thinkingLevel)}`);
			lines.push(`  context: ${contextDisplay(assignment.launch.contextWindow)}`);
			lines.push(`  tools: ${agent.tools.join(", ") || "none"}`);
			if (missing.length) lines.push(`  missing: ${missing.join(", ")}`);
		}
		return lines;
	}

	function modelStatusLines(availableAgents: AgentConfig[]): string[] {
		const config = configStore.load();
		const modelOverrides = Object.entries(config.agentModels);
		const thinkingOverrides = Object.entries(config.agentThinkingLevels)
			.filter((entry): entry is [string, SubagentThinkingLevel] => entry[1] !== undefined);
		const contextOverrides = Object.entries(config.agentContextWindows)
			.filter((entry): entry is [string, number] => entry[1] !== undefined);
		const lines = [
			"Subagent model, thinking, and context configuration:",
			`Main model: ${configStore.resolveMainModel()}`,
			`Global model: ${config.defaultModel ?? "(unset; frontmatter/main fallback)"}`,
			`Global thinking: ${thinkingDisplay(config.defaultThinkingLevel)}`,
			`Global context: ${contextDisplay(config.defaultContextWindow)}`,
			"Individual model overrides:",
			...(modelOverrides.length > 0
				? modelOverrides.sort(([left], [right]) => left.localeCompare(right)).map(([name, model]) => `- ${name}: ${model}`)
				: ["- (none)"]),
			"Individual thinking overrides:",
			...(thinkingOverrides.length > 0
				? thinkingOverrides.sort(([left], [right]) => left.localeCompare(right)).map(([name, level]) => `- ${name}: ${level}`)
				: ["- (none)"]),
			"Individual context overrides:",
			...(contextOverrides.length > 0
				? contextOverrides.sort(([left], [right]) => left.localeCompare(right)).map(([name, contextWindow]) => `- ${name}: ${formatTokenCount(contextWindow)}`)
				: ["- (none)"]),
			"",
			"Effective assignments:",
		];
		for (const agent of availableAgents) {
			const { assignment } = targetSelection(agent.name, availableAgents, { snapshot: config });
			lines.push(`- ${agent.name}: ${modelDisplay(assignment.modelSetting, assignment.launch.model)} · thinking ${thinkingDisplay(assignment.launch.thinkingLevel)} · context ${contextDisplay(assignment.launch.contextWindow)}`);
		}
		return lines;
	}

	function catalogueModelReference(setting: string): string {
		return splitModelThinkingSetting(setting).model;
	}

	async function validateAvailableModel(setting: string, ctx: ExtensionContext): Promise<boolean> {
		if (setting === "main") return true;
		let models: Model<Api>[];
		try {
			models = await listSelectableModels(ctx);
		} catch (error) {
			ctx.ui.notify(`Could not refresh Pi's model catalogue: ${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
		// An aborted refresh yields an empty catalogue; reject quietly.
		if (ctx.signal?.aborted) return false;
		const reference = catalogueModelReference(setting);
		if (findExactModel(models, reference)) return true;
		ctx.ui.notify(
			`Unavailable or unauthenticated model: ${reference}\n\n${SUBAGENT_MODEL_USAGE}`,
			"error",
		);
		return false;
	}

	async function applyModelCommand(
		target: string,
		rawValue: string,
		availableAgents: AgentConfig[],
		ctx: ExtensionContext,
	): Promise<void> {
		const resolved = requireKnownTarget(target, availableAgents, ctx);
		if (!resolved) return;

		let edit: SubagentAssignmentEdit;
		try {
			edit = parseSubagentModelEdit(resolved.target, rawValue);
			const pending = edit.model!;
			if (pending.kind === "set" && !(await validateAvailableModel(pending.setting, ctx))) return;
			await configStore.applyAssignmentEdit(edit);
		} catch (error) {
			ctx.ui.notify(`${error instanceof Error ? error.message : String(error)}\n\n${SUBAGENT_MODEL_USAGE}`, "error");
			return;
		}

		const model = edit.model!;
		if (model.kind === "inherit") {
			ctx.ui.notify(`${target} now inherits the global/frontmatter model setting.`, "info");
		} else if (target === "all") {
			ctx.ui.notify(`All subagents now use ${model.setting}; individual overrides were cleared.`, "info");
		} else {
			ctx.ui.notify(`${target} now uses ${model.setting}.`, "info");
		}
	}

	async function applyThinkingCommand(
		target: string,
		rawValue: string,
		availableAgents: AgentConfig[],
		ctx: ExtensionContext,
	): Promise<void> {
		const resolved = requireKnownTarget(target, availableAgents, ctx);
		if (!resolved) return;

		let edit: SubagentAssignmentEdit;
		try {
			edit = parseSubagentThinkingEdit(resolved.target, rawValue);
			await configStore.applyAssignmentEdit(edit);
		} catch (error) {
			ctx.ui.notify(`${error instanceof Error ? error.message : String(error)}\n\n${SUBAGENT_MODEL_USAGE}`, "error");
			return;
		}

		const thinking = edit.thinking!;
		if (thinking.kind === "default") {
			ctx.ui.notify("All subagents now use Pi's default thinking behavior; individual thinking overrides were cleared.", "info");
		} else if (thinking.kind === "inherit") {
			ctx.ui.notify(`${target} now inherits the global/Pi default thinking level.`, "info");
		} else if (target === "all") {
			ctx.ui.notify(`All subagents now use ${thinking.level} thinking; individual thinking overrides were cleared.`, "info");
		} else {
			ctx.ui.notify(`${target} now uses ${thinking.level} thinking.`, "info");
		}
	}

	async function applyContextCommand(
		target: string,
		rawValue: string,
		availableAgents: AgentConfig[],
		ctx: ExtensionContext,
	): Promise<void> {
		const resolved = requireKnownTarget(target, availableAgents, ctx);
		if (!resolved) return;

		let edit: SubagentAssignmentEdit;
		try {
			edit = parseSubagentContextEdit(resolved.target, rawValue);
			await configStore.applyAssignmentEdit(edit);
		} catch (error) {
			ctx.ui.notify(`${error instanceof Error ? error.message : String(error)}\n\n${SUBAGENT_MODEL_USAGE}`, "error");
			return;
		}

		const context = edit.context!;
		if (context.kind === "default") {
			ctx.ui.notify("All subagents now use their model's own context window; individual context overrides were cleared.", "info");
		} else if (context.kind === "inherit") {
			ctx.ui.notify(`${target} now inherits the global/Pi default context window.`, "info");
		} else if (target === "all") {
			ctx.ui.notify(`All subagents now use a ${formatTokenCount(context.contextWindow)} context window; individual context overrides were cleared.`, "info");
		} else {
			ctx.ui.notify(`${target} now uses a ${formatTokenCount(context.contextWindow)} context window.`, "info");
		}
	}

	async function applyInteractiveConfiguration(
		target: string,
		rawModel: string,
		rawThinking: string,
		rawContext: string,
		availableAgents: AgentConfig[],
		ctx: ExtensionContext,
	): Promise<void> {
		const resolved = resolveSubagentAssignmentTarget(target, availableAgents);

		const edit = parseSubagentAssignmentEdit(resolved.target, rawModel, rawThinking, rawContext);
		const model = edit.model!;
		if (model.kind === "set" && !(await validateAvailableModel(model.setting, ctx))) return;

		await configStore.applyAssignmentEdit(edit);

		const thinking = edit.thinking!;
		const modelNote = model.kind === "inherit" ? "inherited model" : model.setting;
		const thinkingNote = thinking.kind === "default"
			? "Pi default thinking"
			: thinking.kind === "inherit" ? "inherited thinking" : `${thinking.level} thinking`;
		const context = edit.context!;
		const contextNote = context.kind === "default"
			? "Pi default context"
			: context.kind === "inherit" ? "inherited context" : `${formatTokenCount(context.contextWindow)} context`;
		ctx.ui.notify(
			target === "all"
				? `All subagents now use ${modelNote} with ${thinkingNote} and ${contextNote}; individual overrides were cleared.`
				: `${target} now uses ${modelNote} with ${thinkingNote} and ${contextNote}.`,
			"info",
		);
	}

	async function selectSubagentTarget(
		availableAgents: AgentConfig[],
		ctx: ExtensionContext,
	): Promise<string | undefined> {
		const config = configStore.load();
		const global = targetSelection("all", availableAgents, { snapshot: config });
		const globalModel = global.model.kind === "default"
			? "(unset; per-agent fallback)"
			: modelDisplay(global.assignment.modelSetting, global.assignment.launch.model);
		const globalThinking = global.modelSuffixThinkingLevel
			?? (global.thinking.kind === "set" ? global.thinking.level : undefined);
		const items = [
			{
				value: "all",
				label: "All subagents",
				description: `${globalModel} · thinking ${thinkingDisplay(globalThinking)} · context ${contextDisplay(config.defaultContextWindow)} · clears individual overrides`,
			},
			...availableAgents.map((agent) => {
				const { assignment } = targetSelection(agent.name, availableAgents, { snapshot: config });
				return {
					value: agent.name,
					label: agent.name,
					description: `${modelDisplay(assignment.modelSetting, assignment.launch.model)} · thinking ${thinkingDisplay(assignment.launch.thinkingLevel)} · context ${contextDisplay(assignment.launch.contextWindow)}`,
				};
			}),
		];

		return pickScreen(ctx, {
			title: "Configure subagents",
			subtitle: "Choose all subagents or one agent to change model, thinking, and context",
			items,
			columns: { minPrimaryColumnWidth: 18, maxPrimaryColumnWidth: 28 },
			cancelVerb: "close",
		});
	}

	async function selectSubagentModel(
		target: string,
		availableAgents: AgentConfig[],
		models: readonly Model<Api>[],
		ctx: ExtensionContext,
	): Promise<string | undefined> {
		const config = configStore.load();
		const resolved = resolveSubagentAssignmentTarget(target, availableAgents);
		const agent = resolved.agent;

		const current = targetSelection(target, availableAgents, { snapshot: config });
		const currentModelValue = subagentModelPickerValue(current);
		const rawSetting = subagentStoredModelSetting(current);
		const mainModel = configStore.resolveMainModel();
		const choices: SelectScreenItem[] = [];

		if (agent) {
			const inherited = targetSelection(target, availableAgents, {
				snapshot: config,
				edit: parseSubagentModelEdit(resolved.target, "inherit"),
			});
			choices.push({
				value: "inherit",
				label: "Inherit global/frontmatter setting",
				description: `Uses ${modelDisplay(inherited.assignment.modelSetting, inherited.assignment.launch.model)}`,
				searchText: "inherit default global frontmatter",
			});
		}

		choices.push({
			value: "main",
			label: "Main session model",
			description: `${mainModel} · follows future /model changes`,
			searchText: `main default ${mainModel}`,
		});

		for (const model of models) {
			const reference = modelKey(model);
			const isCurrent = reference === currentModelValue;
			choices.push({
				value: reference,
				label: reference,
				description: `${model.name} · ${formatContextWindow(model.contextWindow)} · ${model.reasoning ? "thinking" : "no thinking"}${isCurrent && rawSetting !== undefined && rawSetting !== reference ? ` · configured as ${rawSetting}` : ""}`,
				searchText: `${reference} ${model.name}`,
			});
		}

		return pickScreen(ctx, {
			title: `Select model for ${target === "all" ? "all subagents" : target}`,
			items: choices,
			currentValue: currentModelValue,
			showCurrentMarker: true,
			search: {},
			columns: { minPrimaryColumnWidth: 30, maxPrimaryColumnWidth: 52 },
			confirmVerb: "next",
			cancelVerb: "back",
		});
	}

	async function findCatalogueModel(
		reference: string,
		models: readonly Model<Api>[],
		ctx: ExtensionContext,
	): Promise<Model<Api> | undefined> {
		const target = reference === "main" ? configStore.resolveMainModel() : reference;
		const listed = models.find((model) => modelKey(model) === target);
		if (listed) return listed;
		// The child Pi process enforces model scope and auth at launch; the picker
		// only needs a catalogue match here, so scope is deliberately ignored.
		return resolveModelReference(ctx, target, { optional: true, scope: "ignore" });
	}

	async function selectSubagentThinking(
		target: string,
		modelChoice: string,
		availableAgents: AgentConfig[],
		models: readonly Model<Api>[],
		ctx: ExtensionContext,
	): Promise<string | undefined> {
		const config = configStore.load();
		const resolved = resolveSubagentAssignmentTarget(target, availableAgents);

		const pendingModelEdit = parseSubagentModelEdit(resolved.target, modelChoice);
		const currentSelection = targetSelection(target, availableAgents, { snapshot: config });
		const pendingSelection = targetSelection(target, availableAgents, { snapshot: config, edit: pendingModelEdit });
		const pendingModelSetting = pendingSelection.assignment.modelSetting;
		const catalogueModel = await findCatalogueModel(pendingModelSetting, models, ctx);
		const supported = catalogueModel
			? getSupportedThinkingLevels(catalogueModel).map((level) => normalizeThinkingLevel(level))
			: [...THINKING_LEVELS];

		const currentValue = subagentThinkingPickerValue({
			target: resolved.target,
			current: currentSelection,
			pending: pendingSelection,
		});

		const items: Array<{ value: string; label: string; description: string }> = [];
		if (target === "all") {
			items.push({
				value: "default",
				label: "Pi default",
				description: "Do not pass a --thinking override to child Pi processes",
			});
		} else {
			const inherited = targetSelection(target, availableAgents, {
				snapshot: config,
				edit: { ...pendingModelEdit, thinking: { kind: "inherit" } },
			});
			items.push({
				value: "inherit",
				label: "Inherit global/Pi default",
				description: `Uses ${thinkingDisplay(inherited.assignment.launch.thinkingLevel)}`,
			});
		}

		for (const level of supported) {
			items.push({
				value: level,
				label: level,
				description: THINKING_DESCRIPTIONS[level],
			});
		}

		return pickScreen(ctx, {
			title: `Select thinking for ${target === "all" ? "all subagents" : target}`,
			subtitle: `Model: ${pendingModelSetting}`,
			items,
			currentValue,
			showCurrentMarker: true,
			maxVisibleRows: 10,
			columns: { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 36 },
			confirmVerb: "next",
			cancelVerb: "back",
		});
	}

	async function selectSubagentContext(
		target: string,
		modelChoice: string,
		availableAgents: AgentConfig[],
		models: readonly Model<Api>[],
		ctx: ExtensionContext,
	): Promise<string | undefined> {
		const config = configStore.load();
		const resolved = resolveSubagentAssignmentTarget(target, availableAgents);
		const pending = targetSelection(target, availableAgents, {
			snapshot: config,
			edit: parseSubagentModelEdit(resolved.target, modelChoice),
		});
		const modelSetting = pending.assignment.modelSetting;
		const catalogueModel = await findCatalogueModel(modelSetting, models, ctx);
		const maximum = catalogueModel ? resolveModelContext(catalogueModel).contextWindow : undefined;
		const stored = target === "all" ? config.defaultContextWindow : config.agentContextWindows[target];

		const windows = new Set(maximum ? [maximum, ...contextWindowChoices(maximum)] : []);
		if (stored !== undefined) windows.add(stored);

		const items = [
			target === "all"
				? { value: "default", label: "Pi default", description: "Use each model's own context window" }
				: {
					value: "inherit",
					label: "Inherit global/Pi default",
					description: `Uses ${contextDisplay(config.defaultContextWindow)}`,
				},
			...[...windows].sort((left, right) => right - left).map((window) => ({
				value: String(window),
				label: formatTokenCount(window),
				description: maximum !== undefined && maximum > 0 && window > maximum
					? `Capped at the model's ${formatTokenCount(maximum)}`
					: window === maximum ? "Model maximum" : "",
			})),
		];

		return pickScreen(ctx, {
			title: `Select context window for ${target === "all" ? "all subagents" : target}`,
			subtitle: `Model: ${modelSetting} · other sizes: /subagents context ${target} <tokens>`,
			items,
			currentValue: stored === undefined ? items[0]!.value : String(stored),
			showCurrentMarker: true,
			maxVisibleRows: 10,
			columns: { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 36 },
			confirmVerb: "apply",
			cancelVerb: "back",
		});
	}

	async function runInteractiveModelCommand(availableAgents: AgentConfig[], ctx: ExtensionContext): Promise<void> {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(`Interactive subagent model configuration requires TUI mode.\n\n${SUBAGENT_MODEL_USAGE}`, "error");
			return;
		}
		let models: Model<Api>[];
		try {
			models = await listSelectableModels(ctx);
		} catch (error) {
			ctx.ui.notify(`Could not refresh Pi's model catalogue: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		// An aborted refresh yields an empty catalogue; exit without notifying.
		if (ctx.signal?.aborted) return;

		while (true) {
			const target = await selectSubagentTarget(availableAgents, ctx);
			if (!target) return;

			// Back returns one screen: context to thinking, thinking to model,
			// and model to target selection.
			let applied = false;
			while (!applied) {
				const model = await selectSubagentModel(target, availableAgents, models, ctx);
				if (model === undefined) break;
				while (!applied) {
					const thinking = await selectSubagentThinking(target, model, availableAgents, models, ctx);
					if (thinking === undefined) break;
					const context = await selectSubagentContext(target, model, availableAgents, models, ctx);
					if (context === undefined) continue;
					await applyInteractiveConfiguration(target, model, thinking, context, availableAgents, ctx);
					applied = true;
				}
			}
		}
	}


	return {
		description: "View and configure subagent models, thinking levels, and context windows",
		getArgumentCompletions: (prefix: string) => {
			const agentCommands = registry.load().flatMap((agent) => [
				`model ${agent.name} main`,
				`thinking ${agent.name} inherit`,
				`context ${agent.name} inherit`,
			]);
			const values = ["runs", "cancel", "status", "models", "model", "model all main", "thinking all default", "thinking all medium", "context all default", "context all 200k", ...agentCommands];
			const matches = values.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args: string, ctx: ExtensionContext) => {
			configStore.rememberMainModel(ctx.model);
			const agents = registry.load();
			const parts = args.trim().split(/\s+/).filter(Boolean);
			try {
				if (parts[0] === "runs" && parts.length === 1) {
					ctx.ui.notify(formatRunReports(dependencies.runs?.list() ?? [], false), "info");
					return;
				}
				if (parts[0] === "cancel" && parts.length === 2) {
					const runs = dependencies.runs;
					if (!runs) throw new Error("No active background subagent runs.");
					ctx.ui.notify(formatRunReports(runs.cancel([parts[1]!]), false), "info");
					return;
				}
				if (parts.length === 0) {
					if (ctx.mode === "tui") await runInteractiveModelCommand(agents, ctx);
					else ctx.ui.notify(statusLines(agents).join("\n"), "info");
					return;
				}
				if (parts.length === 1 && parts[0] === "status") {
					ctx.ui.notify(statusLines(agents).join("\n"), "info");
					return;
				}
				if (parts.length === 1 && parts[0] === "models") {
					ctx.ui.notify(modelStatusLines(agents).join("\n"), "info");
					return;
				}
				if (parts[0] === "model") {
					if (parts.length === 1) {
						await runInteractiveModelCommand(agents, ctx);
						return;
					}
					if (parts.length === 3) {
						await applyModelCommand(parts[1]!, parts[2]!, agents, ctx);
						return;
					}
				}
				if (parts[0] === "thinking" && parts.length === 3) {
					await applyThinkingCommand(parts[1]!, parts[2]!, agents, ctx);
					return;
				}
				if (parts[0] === "context" && parts.length === 3) {
					await applyContextCommand(parts[1]!, parts[2]!, agents, ctx);
					return;
				}
				ctx.ui.notify(SUBAGENT_MODEL_USAGE, "error");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	};
}
