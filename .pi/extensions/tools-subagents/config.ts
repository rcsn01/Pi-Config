import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	parseModelReference,
	THINKING_SUFFIX_PATTERN,
	validateContextWindow as validateSharedContextWindow,
	type ParsedModelReference,
} from "../_shared/model-reference.ts";
import { MODEL_THINKING_LEVELS, normalizeThinkingLevel as normalizeSharedThinkingLevel } from "../_shared/model-thinking.ts";
import { DEFAULT_SENTINEL } from "../_shared/pi-defaults.ts";
import type { AgentConfig } from "../_shared/subagent-service.ts";
import { isRecord, mutateSettingsDocument, PROJECT_SETTINGS_PATH, readSettingsDocument } from "../_shared/settings-document.ts";

export const MAIN_MODEL_SETTING = "main";
export const LEGACY_MAIN_MODEL_SETTING = "default";
export const THINKING_LEVELS = MODEL_THINKING_LEVELS;

const SUBAGENTS_SETTINGS_KEY = "subagents";

export type SubagentThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ModelConfiguration {
	defaultModel?: string;
	agentModels: Record<string, string>;
	defaultThinkingLevel?: SubagentThinkingLevel;
	agentThinkingLevels: Record<string, SubagentThinkingLevel | undefined>;
	defaultContextWindow?: number;
	agentContextWindows: Record<string, number | undefined>;
}

export interface ResolveModelOptions {
	agentName: string;
	config?: unknown;
	explicitModel?: string;
	frontmatterModel?: string;
	mainModel: string | { provider: unknown; id: unknown } | undefined;
}

export interface ResolveLaunchOptions extends ResolveModelOptions {
	explicitThinkingLevel?: unknown;
	explicitContextWindow?: unknown;
}

export interface ResolvedLaunchConfiguration {
	model: string;
	thinkingLevel?: SubagentThinkingLevel;
	contextWindow?: number;
}

export interface ResolveLaunchBatchRequest {
	readonly agent: AgentConfig;
	readonly explicitModel?: string;
	readonly explicitThinkingLevel?: SubagentThinkingLevel;
}

export interface ResolvedSubagentAssignment {
	/** Canonical selected setting before `main` becomes a concrete model. */
	modelSetting: string;
	/** Resolved launch fields; the child caps contextWindow at its model's own window. */
	launch: ResolvedLaunchConfiguration;
}

export interface ExtensionConfig extends ModelConfiguration {
	maxConcurrency?: number;
}

export type SubagentAssignmentTarget = { kind: "all" } | { kind: "agent"; name: string };

export type SubagentModelEdit =
	| { readonly kind: "set"; readonly setting: string }
	| { readonly kind: "inherit" };

export type SubagentThinkingEdit =
	| { readonly kind: "set"; readonly level: SubagentThinkingLevel }
	| { readonly kind: "inherit" }
	| { readonly kind: "default" };

export type SubagentContextEdit =
	| { readonly kind: "set"; readonly contextWindow: number }
	| { readonly kind: "inherit" }
	| { readonly kind: "default" };

/** Direct stored model choice for one assignment target; a read result, never persisted. */
export type SubagentAssignmentModelSelection =
	| { readonly kind: "default" }
	| { readonly kind: "inherit" }
	| { readonly kind: "set"; readonly setting: string };

/** One semantic model/thinking/context edit; the same value is previewed and committed. */
export interface SubagentAssignmentEdit {
	readonly target: SubagentAssignmentTarget;
	readonly model?: SubagentModelEdit;
	readonly thinking?: SubagentThinkingEdit;
	readonly context?: SubagentContextEdit;
}

/** Discriminated target so an individual selection always carries its matching AgentConfig. */
export type AssignmentSelectionTarget =
	| {
			readonly target: { readonly kind: "all" };
			readonly agent?: never;
	  }
	| {
			readonly target: { readonly kind: "agent"; readonly name: string };
			readonly agent: AgentConfig;
	  };

export type ResolveAssignmentSelectionOptions = AssignmentSelectionTarget & {
	config?: unknown;
	mainModel: string | { provider: unknown; id: unknown } | undefined;
};

export type ResolveStoredAssignmentSelectionOptions = AssignmentSelectionTarget & {
	snapshot?: ExtensionConfig;
	edit?: SubagentAssignmentEdit;
};

/** One target's direct choices plus its effective assignment, resolved together. */
export interface ResolvedSubagentAssignmentSelection {
	/** Direct target choice used by the model picker. */
	readonly model: SubagentAssignmentModelSelection;
	/** Legacy :thinking suffix on the direct target model choice, if present. */
	readonly modelSuffixThinkingLevel?: SubagentThinkingLevel;
	/** Direct target thinking choice, excluding any model suffix. */
	readonly thinking: SubagentThinkingEdit;
	/** Effective assignment after fallback and current Main-model resolution. */
	readonly assignment: ResolvedSubagentAssignment;
}

export interface ResolveStoredAssignmentOptions {
	snapshot?: ExtensionConfig;
	edit?: SubagentAssignmentEdit;
	explicitModel?: string;
	explicitThinkingLevel?: SubagentThinkingLevel;
}

export interface SubagentConfigStore {
	readonly configPath: string;
	load(): ExtensionConfig;
	applyAssignmentEdit(edit: SubagentAssignmentEdit): Promise<void>;
	rememberMainModel(model: { provider: unknown; id: unknown } | undefined): void;
	resolveMainModel(): string;
	resolveAssignment(agent: AgentConfig, options?: ResolveStoredAssignmentOptions): ResolvedSubagentAssignment;
	resolveAssignmentSelection(options: ResolveStoredAssignmentSelectionOptions): ResolvedSubagentAssignmentSelection;
	resolveLaunchBatch(
		requests: readonly ResolveLaunchBatchRequest[],
		snapshot?: ExtensionConfig,
	): readonly ResolvedLaunchConfiguration[];
	setSettingsPath(path: string): void;
	migrateLegacy(): Promise<boolean>;
}


function requireDocument(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Subagent config must contain a JSON object.");
	return value;
}

function modelLabel(label: string): string {
	return label ? `Subagent ${label}` : "Subagent model";
}

/** Validate and canonicalize a configured model setting. */
export function normalizeModelSetting(value: unknown, label = "model setting"): string {
	if (typeof value !== "string") {
		throw new Error(`${modelLabel(label)} must be a string containing "main" or "provider/model".`);
	}

	const setting = value.trim();
	if (!setting) {
		throw new Error(`${modelLabel(label)} cannot be empty; use "main" or "provider/model".`);
	}
	if (setting.toLowerCase() === MAIN_MODEL_SETTING || setting.toLowerCase() === LEGACY_MAIN_MODEL_SETTING) {
		return MAIN_MODEL_SETTING;
	}
	let parsed: ParsedModelReference;
	try {
		parsed = parseModelReference(setting, { allowThinkingSuffix: true });
	} catch {
		throw new Error(`${modelLabel(label)} must be "main" or a canonical "provider/model" identifier.`);
	}
	if (parsed.kind !== "qualified") {
		throw new Error(`${modelLabel(label)} must be "main" or a canonical "provider/model" identifier.`);
	}
	// Reconstruct so the returned setting keeps a legitimately stored :thinking suffix.
	return `${parsed.provider}/${parsed.modelId}${parsed.thinkingLevel ? `:${parsed.thinkingLevel}` : ""}`;
}

/** Validate and canonicalize a configured thinking level. */
export function normalizeThinkingLevel(value: unknown, label = "thinking level"): SubagentThinkingLevel {
	try {
		return normalizeSharedThinkingLevel(value, { label: `Subagent ${label}` }) as SubagentThinkingLevel;
	} catch {
		throw new Error(`Subagent ${label} must be one of: ${THINKING_LEVELS.join(", ")}.`);
	}
}

/** Validate a configured context window (positive integer tokens). */
function validateContextWindow(value: unknown, label = "context window"): number {
	return validateSharedContextWindow(value, `Subagent ${label}`);
}

function parseConfiguredThinkingLevel(value: unknown, label: string): SubagentThinkingLevel | undefined {
	if (value === DEFAULT_SENTINEL) return undefined;
	return normalizeThinkingLevel(value, label);
}

function parseConfiguredContextWindow(value: unknown, label: string): number | undefined {
	if (value === DEFAULT_SENTINEL) return undefined;
	return validateContextWindow(value, label);
}

/** Split Pi's optional provider/model:thinking shorthand into independent settings. */
export function splitModelThinkingSetting(value: unknown): { model: string; thinkingLevel?: SubagentThinkingLevel } {
	const setting = normalizeModelSetting(value);
	const match = setting.match(THINKING_SUFFIX_PATTERN);
	if (!match) return { model: setting };
	return {
		model: normalizeModelSetting(match[1], "model without thinking suffix"),
		thinkingLevel: normalizeThinkingLevel(match[2], "model thinking suffix"),
	};
}

/** Parse only the model-related portion of config.json while rejecting malformed settings. */
export function parseModelConfiguration(value: unknown): ModelConfiguration {
	const document = requireDocument(value);
	const parsed: ModelConfiguration = { agentModels: {}, agentThinkingLevels: {}, agentContextWindows: {} };

	if (Object.hasOwn(document, "defaultModel")) {
		parsed.defaultModel = normalizeModelSetting(document.defaultModel, "config defaultModel");
	}

	if (Object.hasOwn(document, "agentModels")) {
		if (!isRecord(document.agentModels)) {
			throw new Error("Subagent config agentModels must be a JSON object mapping agent names to models.");
		}
		for (const [agentName, setting] of Object.entries(document.agentModels)) {
			if (!agentName.trim()) throw new Error("Subagent config agentModels cannot contain an empty agent name.");
			parsed.agentModels[agentName] = normalizeModelSetting(setting, `config agentModels.${agentName}`);
		}
	}

	if (Object.hasOwn(document, "defaultThinkingLevel")) {
		const level = parseConfiguredThinkingLevel(document.defaultThinkingLevel, "config defaultThinkingLevel");
		if (level !== undefined) parsed.defaultThinkingLevel = level;
	}

	if (Object.hasOwn(document, "agentThinkingLevels")) {
		if (!isRecord(document.agentThinkingLevels)) {
			throw new Error("Subagent config agentThinkingLevels must be a JSON object mapping agent names to thinking levels.");
		}
		for (const [agentName, level] of Object.entries(document.agentThinkingLevels)) {
			if (!agentName.trim()) throw new Error("Subagent config agentThinkingLevels cannot contain an empty agent name.");
			const parsedLevel = parseConfiguredThinkingLevel(level, `config agentThinkingLevels.${agentName}`);
			if (parsedLevel !== undefined) parsed.agentThinkingLevels[agentName] = parsedLevel;
		}
	}

	if (Object.hasOwn(document, "defaultContextWindow")) {
		const contextWindow = parseConfiguredContextWindow(document.defaultContextWindow, "config defaultContextWindow");
		if (contextWindow !== undefined) parsed.defaultContextWindow = contextWindow;
	}

	if (Object.hasOwn(document, "agentContextWindows")) {
		if (!isRecord(document.agentContextWindows)) {
			throw new Error("Subagent config agentContextWindows must be a JSON object mapping agent names to context windows.");
		}
		for (const [agentName, contextWindow] of Object.entries(document.agentContextWindows)) {
			if (!agentName.trim()) throw new Error("Subagent config agentContextWindows cannot contain an empty agent name.");
			const parsedContextWindow = parseConfiguredContextWindow(contextWindow, `config agentContextWindows.${agentName}`);
			if (parsedContextWindow !== undefined) parsed.agentContextWindows[agentName] = parsedContextWindow;
		}
	}

	return parsed;
}

/** Parse the model configuration plus the maxConcurrency rule from one settings namespace. */
export function parseSubagentExtensionConfig(document: Record<string, unknown>): ExtensionConfig {
	const modelConfig = parseModelConfiguration(document);
	const maxConcurrency = document.maxConcurrency;
	if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || (maxConcurrency as number) < 1))
		throw new Error("Subagent config maxConcurrency must be a positive integer.");
	return { ...modelConfig, maxConcurrency: maxConcurrency as number | undefined };
}

/** The Main-model rule: canonical provider/model identity; throws when the main session has no model. */
export function canonicalMainModel(model: string | { provider: unknown; id: unknown } | undefined): string {
	if (typeof model === "string") {
		const canonical = normalizeModelSetting(model, "main session model");
		if (canonical === MAIN_MODEL_SETTING) {
			throw new Error("The main session model must resolve to a concrete provider/model identifier.");
		}
		return canonical;
	}
	if (!model || typeof model.provider !== "string" || typeof model.id !== "string") {
		throw new Error("Cannot resolve subagent model \"main\": the main session has no active model.");
	}
	return normalizeModelSetting(`${model.provider}/${model.id}`, "main session model");
}

/** Effective model, thinking, and context precedence over one already-parsed configuration. */
function resolveParsedSubagentAssignment(
	options: ResolveLaunchOptions,
	config: ModelConfiguration,
): ResolvedSubagentAssignment {
	let selectedModel: string;
	if (options.explicitModel !== undefined) {
		selectedModel = normalizeModelSetting(options.explicitModel, "invocation model override");
	} else if (Object.hasOwn(config.agentModels, options.agentName)) {
		selectedModel = config.agentModels[options.agentName]!;
	} else if (config.defaultModel !== undefined) {
		selectedModel = config.defaultModel;
	} else if (options.frontmatterModel?.trim()) {
		selectedModel = normalizeModelSetting(options.frontmatterModel, `agent ${options.agentName} frontmatter model`);
	} else {
		selectedModel = MAIN_MODEL_SETTING;
	}

	const selected = splitModelThinkingSetting(selectedModel);
	const agentThinking = Object.hasOwn(config.agentThinkingLevels, options.agentName)
		? config.agentThinkingLevels[options.agentName]
		: undefined;
	const thinkingLevel = options.explicitThinkingLevel !== undefined
		? normalizeThinkingLevel(options.explicitThinkingLevel, "invocation thinking level override")
		: options.explicitModel !== undefined && selected.thinkingLevel !== undefined
			? selected.thinkingLevel
			: agentThinking ?? selected.thinkingLevel ?? config.defaultThinkingLevel;
	const contextWindow = options.explicitContextWindow !== undefined
		? validateContextWindow(options.explicitContextWindow, "invocation context window override")
		: Object.hasOwn(config.agentContextWindows, options.agentName)
			? config.agentContextWindows[options.agentName]
			: config.defaultContextWindow;

	return {
		modelSetting: selected.model,
		launch: {
			model: selected.model === MAIN_MODEL_SETTING ? canonicalMainModel(options.mainModel) : selected.model,
			thinkingLevel,
			contextWindow,
		},
	};
}

/** Resolve the effective assignment used by displays and child launch preparation. */
export function resolveSubagentAssignment(options: ResolveLaunchOptions): ResolvedSubagentAssignment {
	return resolveParsedSubagentAssignment(options, parseModelConfiguration(options.config ?? {}));
}

/**
 * Resolve one target's direct model and thinking choices together with its effective
 * assignment. Direct choices describe the stored target setting; equal effective
 * values cannot hide the difference between a direct choice and a fallback.
 */
export function resolveSubagentAssignmentSelection(
	options: ResolveAssignmentSelectionOptions,
): ResolvedSubagentAssignmentSelection {
	const config = parseModelConfiguration(options.config ?? {});
	const isAgent = options.target.kind === "agent";
	// A well-typed individual selection always carries its matching AgentConfig; an
	// `all` selection has none, so frontmatter participates only for individual targets.
	const assignment = resolveParsedSubagentAssignment(
		{
			agentName: isAgent ? options.target.name : "",
			frontmatterModel: isAgent ? options.agent?.model : undefined,
			mainModel: options.mainModel,
		},
		config,
	);

	const directModel = isAgent ? config.agentModels[options.target.name] : config.defaultModel;
	const modelSuffixThinkingLevel = directModel === undefined
		? undefined
		: splitModelThinkingSetting(directModel).thinkingLevel;
	const directThinking = isAgent ? config.agentThinkingLevels[options.target.name] : config.defaultThinkingLevel;

	return {
		model: directModel === undefined
			? { kind: isAgent ? "inherit" : "default" }
			: { kind: "set", setting: directModel },
		...(modelSuffixThinkingLevel === undefined ? {} : { modelSuffixThinkingLevel }),
		thinking: directThinking === undefined
			? { kind: isAgent ? "inherit" : "default" }
			: { kind: "set", level: directThinking },
		assignment,
	};
}

/** Resolve one agent name against the roster; the sole owner of the unknown-target error format. */
export function resolveSubagentAgent(name: string, agents: readonly AgentConfig[]): AgentConfig {
	const found = agents.find((candidate) => candidate.name === name);
	if (!found) {
		throw new Error(`Unknown subagent: ${name}. Available: ${agents.map((candidate) => candidate.name).join(", ") || "none"}`);
	}
	return found;
}

/** Command-grammar layer: the "all" sentinel, otherwise a roster lookup through resolveSubagentAgent. */
export function resolveSubagentAssignmentTarget(
	target: string,
	agents: readonly AgentConfig[],
): AssignmentSelectionTarget {
	if (target === "all") return { target: { kind: "all" } };
	return { target: { kind: "agent", name: target }, agent: resolveSubagentAgent(target, agents) };
}

/** Command label for edit diagnostics; the "all" target is addressed as itself. */
function targetName(target: SubagentAssignmentTarget): string {
	return target.kind === "all" ? "all" : target.name;
}

/** Parse one raw model setting word into a model edit; "inherit" (case-insensitive) inherits. */
export function parseSubagentModelEdit(target: SubagentAssignmentTarget, value: string): SubagentAssignmentEdit {
	const setting = value.trim();
	return setting.toLowerCase() === "inherit"
		? { target, model: { kind: "inherit" } }
		: { target, model: { kind: "set", setting: normalizeModelSetting(setting, `model for ${targetName(target)}`) } };
}

/** Parse one raw thinking word into a thinking edit; "default" and "inherit" are direct keywords. */
export function parseSubagentThinkingEdit(target: SubagentAssignmentTarget, value: string): SubagentAssignmentEdit {
	const level = value.trim().toLowerCase();
	if (level === "default") return { target, thinking: { kind: "default" } };
	if (level === "inherit") return { target, thinking: { kind: "inherit" } };
	return { target, thinking: { kind: "set", level: normalizeThinkingLevel(level, `thinking level for ${targetName(target)}`) } };
}

/** Parse a token count such as `200000`, `200k`, or `1m`. */
function parseContextWindowTokens(value: string, label: string): number {
	const match = value.match(/^(\d+(?:\.\d+)?)([km]?)$/);
	const scale = match?.[2] === "m" ? 1_000_000 : match?.[2] === "k" ? 1_000 : 1;
	const tokens = match ? Number(match[1]) * scale : Number.NaN;
	// Rounding only absorbs floating-point error from a suffix; bare fractions stay invalid.
	const contextWindow = scale === 1 ? tokens : Math.round(tokens);
	if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
		throw new Error(`Subagent ${label} must be a positive token count such as 200000, 200k, or 1m.`);
	}
	return contextWindow;
}

/** Parse one raw context window word into a context edit; "default" and "inherit" are direct keywords. */
export function parseSubagentContextEdit(target: SubagentAssignmentTarget, value: string): SubagentAssignmentEdit {
	const setting = value.trim().toLowerCase();
	if (setting === "default") return { target, context: { kind: "default" } };
	if (setting === "inherit") return { target, context: { kind: "inherit" } };
	return {
		target,
		context: { kind: "set", contextWindow: parseContextWindowTokens(setting, `context window for ${targetName(target)}`) },
	};
}

/** Parse all raw words into one combined edit (used by the interactive flow). */
export function parseSubagentAssignmentEdit(
	target: SubagentAssignmentTarget,
	modelValue: string,
	thinkingValue: string,
	contextValue: string,
): SubagentAssignmentEdit {
	return {
		...parseSubagentModelEdit(target, modelValue),
		thinking: parseSubagentThinkingEdit(target, thinkingValue).thinking,
		context: parseSubagentContextEdit(target, contextValue).context,
	};
}

/**
 * What a model picker marks current for one target's stored choice: the suffix-stripped
 * effective setting, "inherit", or "main". Reads the assignment, not the stored setting,
 * so a stored `provider/model:high` marks the catalogue row `provider/model`.
 */
export function subagentModelPickerValue(selection: ResolvedSubagentAssignmentSelection): string {
	return selection.model.kind === "set"
		? selection.assignment.modelSetting
		: selection.model.kind === "inherit" ? "inherit" : "main";
}

/** The explicitly stored model setting with any suffix, else undefined; drives the "configured as …" note. */
export function subagentStoredModelSetting(selection: ResolvedSubagentAssignmentSelection): string | undefined {
	return selection.model.kind === "set" ? selection.model.setting : undefined;
}

/**
 * Current thinking value for a thinking picker, given the pending model choice. The two
 * target kinds invert the suffix/thinking precedence: for `all`, a direct model suffix on
 * the same pending model wins over an explicitly set global thinking level; for an agent,
 * an explicitly set thinking level wins over the suffix.
 */
export function subagentThinkingPickerValue(options: {
	target: SubagentAssignmentTarget;
	current: ResolvedSubagentAssignmentSelection;
	/** The same target's selection with the pending model edit applied (preview through the store seam). */
	pending: ResolvedSubagentAssignmentSelection;
}): "inherit" | "default" | SubagentThinkingLevel {
	const sameModel = options.current.assignment.modelSetting === options.pending.assignment.modelSetting;
	if (options.target.kind === "all") {
		return sameModel && options.current.modelSuffixThinkingLevel
			? options.current.modelSuffixThinkingLevel
			: options.current.thinking.kind === "set" ? options.current.thinking.level : "default";
	}
	return options.current.thinking.kind === "set"
		? options.current.thinking.level
		: sameModel && options.current.modelSuffixThinkingLevel
			? options.current.assignment.launch.thinkingLevel!
			: "inherit";
}

function requireAssignmentTarget(target: SubagentAssignmentTarget): SubagentAssignmentTarget {
	if (target?.kind === "agent") {
		if (!target.name.trim()) throw new Error("Subagent agent name cannot be empty.");
		return target;
	}
	if (target?.kind === "all") return target;
	throw new Error(`Unknown subagent assignment target: ${String((target as { kind?: unknown } | undefined)?.kind)}.`);
}

/**
 * Apply one high-level assignment edit to a Settings namespace without mutating the input.
 * @internal Shared by the production store and its in-memory test adapter.
 */
export function applySubagentAssignmentEdit(
	document: unknown,
	edit: SubagentAssignmentEdit,
): Record<string, unknown> {
	if (!edit.model && !edit.thinking && !edit.context) {
		throw new Error("Subagent assignment edit must include a model, thinking, or context change.");
	}
	const next: Record<string, unknown> = { ...requireDocument(document) };
	const parsed = parseModelConfiguration(next);
	let agentModels = { ...parsed.agentModels };
	let agentThinkingLevels = { ...parsed.agentThinkingLevels };
	const agentContextWindows = { ...parsed.agentContextWindows };
	const target = requireAssignmentTarget(edit.target);

	if (edit.model) {
		switch (edit.model.kind) {
			case "set": {
				const setting = normalizeModelSetting(
					edit.model.setting,
					target.kind === "all" ? "default model" : `model for ${target.name}`,
				);
				if (target.kind === "all") {
					agentModels = {};
					next.defaultModel = setting;
				} else {
					agentModels = { ...agentModels, [target.name]: setting };
				}
				next.agentModels = agentModels;
				break;
			}
			case "inherit":
				if (target.kind !== "agent") throw new Error('"inherit" applies only to an individual agent.');
				delete agentModels[target.name];
				next.agentModels = agentModels;
				break;
			default:
				throw new Error(`Unknown subagent model edit kind: ${String((edit.model as { kind?: unknown }).kind)}.`);
		}
	}

	if (edit.thinking) {
		switch (edit.thinking.kind) {
			case "set": {
				const level = normalizeThinkingLevel(
					edit.thinking.level,
					target.kind === "all" ? "default thinking level" : `thinking level for ${target.name}`,
				);
				if (target.kind === "all") {
					agentThinkingLevels = {};
					next.defaultThinkingLevel = level;
				} else {
					agentThinkingLevels = { ...agentThinkingLevels, [target.name]: level };
				}
				next.agentThinkingLevels = agentThinkingLevels;
				break;
			}
			case "default":
				// Pi-default thinking is a global-only operation; individual targets keep the
				// standard thinking-level diagnostic so direct-command text stays unchanged.
				if (target.kind !== "all") {
					throw new Error(`Subagent thinking level for ${target.name} must be one of: ${THINKING_LEVELS.join(", ")}.`);
				}
				agentThinkingLevels = {};
				next.agentThinkingLevels = agentThinkingLevels;
				delete next.defaultThinkingLevel;
				break;
			case "inherit":
				// Thinking inheritance is an individual-only operation; a global target keeps
				// the standard thinking-level diagnostic so direct-command text stays unchanged.
				if (target.kind !== "agent") {
					throw new Error(`Subagent thinking level for all must be one of: ${THINKING_LEVELS.join(", ")}.`);
				}
				delete agentThinkingLevels[target.name];
				next.agentThinkingLevels = agentThinkingLevels;
				break;
			default:
				throw new Error(`Unknown subagent thinking edit kind: ${String((edit.thinking as { kind?: unknown }).kind)}.`);
		}
	}

	if (edit.context) {
		switch (edit.context.kind) {
			case "set": {
				const contextWindow = validateContextWindow(
					edit.context.contextWindow,
					target.kind === "all" ? "default context window" : `context window for ${target.name}`,
				);
				if (target.kind === "all") {
					next.defaultContextWindow = contextWindow;
					next.agentContextWindows = {};
				} else {
					next.agentContextWindows = { ...agentContextWindows, [target.name]: contextWindow };
				}
				break;
			}
			case "default":
				if (target.kind !== "all") throw new Error('Context window "default" applies only to all subagents.');
				delete next.defaultContextWindow;
				next.agentContextWindows = {};
				break;
			case "inherit":
				if (target.kind !== "agent") throw new Error('Context window "inherit" applies only to an individual agent.');
				delete agentContextWindows[target.name];
				next.agentContextWindows = agentContextWindows;
				break;
			default:
				throw new Error(`Unknown subagent context edit kind: ${String((edit.context as { kind?: unknown }).kind)}.`);
		}
	}

	parseModelConfiguration(next);
	return next;
}

/** Add the CLI option that actually selects the child model. */
export function appendChildModelArgument(args: readonly string[], resolvedModel: string): string[] {
	const model = normalizeModelSetting(resolvedModel, "resolved child model");
	if (model === MAIN_MODEL_SETTING) {
		throw new Error("A child model must be resolved to provider/model before building Pi arguments.");
	}
	return [...args, "--model", model];
}

/** Add an explicit child thinking level while leaving Pi defaults untouched when unset. */
export function appendChildThinkingArgument(
	args: readonly string[],
	thinkingLevel: SubagentThinkingLevel | undefined,
): string[] {
	return thinkingLevel === undefined
		? [...args]
		: [...args, "--thinking", normalizeThinkingLevel(thinkingLevel, "resolved child thinking level")];
}

export interface SubagentConfigStoreOptions {
	settingsPath?: string;
	/** Optional path to a legacy config.json whose model settings are honored until settings.json gains a subagents key. */
	legacyConfigPath?: string;
}

export function createSubagentConfigStore(options: SubagentConfigStoreOptions = {}): SubagentConfigStore {
	let settingsPath = options.settingsPath ?? PROJECT_SETTINGS_PATH;
	const legacyPath = options.legacyConfigPath;
	let activeMainModel: string | undefined;
	const readLegacyDocument = (): Record<string, unknown> | undefined => {
		if (!legacyPath || !fs.existsSync(legacyPath)) return undefined;
		try {
			const value: unknown = JSON.parse(fs.readFileSync(legacyPath, "utf-8"));
			return isRecord(value) ? value : undefined;
		} catch { return undefined; }
	};
	const namespaceFrom = (document: Record<string, unknown>): Record<string, unknown> | undefined => {
		if (!Object.hasOwn(document, SUBAGENTS_SETTINGS_KEY)) return undefined;
		const namespace = document[SUBAGENTS_SETTINGS_KEY];
		if (!isRecord(namespace)) throw new Error(`Subagent settings "${SUBAGENTS_SETTINGS_KEY}" must be a JSON object.`);
		return namespace;
	};
	const readSettingsNamespace = (): Record<string, unknown> =>
		namespaceFrom(readSettingsDocument(settingsPath)) ?? readLegacyDocument() ?? {};
	const load = (): ExtensionConfig => parseSubagentExtensionConfig(readSettingsNamespace());
	const resolveAssignment = (agent: AgentConfig, options: ResolveStoredAssignmentOptions = {}): ResolvedSubagentAssignment => {
		let config: unknown = options.snapshot ?? readSettingsNamespace();
		if (options.edit) config = applySubagentAssignmentEdit(config, options.edit);
		return resolveSubagentAssignment({ agentName: agent.name, config, explicitModel: options.explicitModel,
			explicitThinkingLevel: options.explicitThinkingLevel, frontmatterModel: agent.model, mainModel: activeMainModel });
	};
	const resolveAssignmentSelection = (
		options: ResolveStoredAssignmentSelectionOptions,
	): ResolvedSubagentAssignmentSelection => {
		let config: unknown = options.snapshot ?? readSettingsNamespace();
		if (options.edit) config = applySubagentAssignmentEdit(config, options.edit);
		return resolveSubagentAssignmentSelection({ ...options, config, mainModel: activeMainModel });
	};
	const resolveLaunchBatch = (
		requests: readonly ResolveLaunchBatchRequest[],
		snapshot?: ExtensionConfig,
	): readonly ResolvedLaunchConfiguration[] => {
		const mainModel = activeMainModel;
		const config: ModelConfiguration = snapshot ?? parseModelConfiguration(readSettingsNamespace());
		return requests.map(({ agent, explicitModel, explicitThinkingLevel }) =>
			resolveParsedSubagentAssignment({
				agentName: agent.name,
				frontmatterModel: agent.model,
				explicitModel,
				explicitThinkingLevel,
				mainModel,
			}, config).launch);
	};
	return {
		get configPath() { return settingsPath; },
		load,
		async applyAssignmentEdit(edit) {
			await mutateSettingsDocument(settingsPath, (document) => {
				const base = namespaceFrom(document) ?? readLegacyDocument() ?? {};
				const namespace = applySubagentAssignmentEdit(structuredClone(base), edit);
				return { ...document, [SUBAGENTS_SETTINGS_KEY]: namespace };
			});
		},
		rememberMainModel(model) { activeMainModel = model ? canonicalMainModel(model) : undefined; },
		resolveMainModel() { return canonicalMainModel(activeMainModel); },
		resolveAssignment,
		resolveAssignmentSelection,
		resolveLaunchBatch,
		setSettingsPath(path) { settingsPath = path; },
		async migrateLegacy() {
			if (Object.hasOwn(readSettingsDocument(settingsPath), SUBAGENTS_SETTINGS_KEY)) return false;
			const legacy = readLegacyDocument();
			if (!legacy) return false;
			try { parseModelConfiguration(legacy); } catch { return false; }
			let copied = false;
			await mutateSettingsDocument(settingsPath, (document) => {
				if (Object.hasOwn(document, SUBAGENTS_SETTINGS_KEY)) return document;
				copied = true;
				return { ...document, [SUBAGENTS_SETTINGS_KEY]: legacy };
			});
			if (copied && legacyPath) await fs.promises.rm(legacyPath, { force: true }).catch(() => undefined);
			return copied;
		},
	};
}

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const LEGACY_CONFIG_PATH = path.join(EXT_DIR, "config.json");

let defaultSubagentConfig: SubagentConfigStore | undefined;

/** Lazily preserve the standalone helper default without binding Settings at module load. */
export function getDefaultSubagentConfig(): SubagentConfigStore {
	return defaultSubagentConfig ??= createSubagentConfigStore({
		settingsPath: PROJECT_SETTINGS_PATH,
		legacyConfigPath: LEGACY_CONFIG_PATH,
	});
}
