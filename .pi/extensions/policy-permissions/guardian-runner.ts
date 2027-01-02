/**
 * Guardian uses the host's live model catalog and authenticated provider stream.
 * Each review sends a fresh prompt plus evidence and can only return a verdict;
 * it never executes a tool or sees the host's tool set, extensions, or session.
 */
import { clampThinkingLevel, type Api, type AssistantMessage, type Model, type Usage } from "@earendil-works/pi-ai";
import { type ExtensionContext, parseFrontmatter, SettingsManager } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getObservabilityService, type ObservabilitySource } from "../_shared/observability.ts";
import { ModelReferenceError, resolveModelReference, type RefreshableModelLookup } from "../_shared/model-reference.ts";
import {
	composeGuardianTask,
	guardianClassificationToolContract,
	settleGuardianResponse,
	type GuardianTranscriptMessage,
} from "./guardian-verdict.ts";
import { withoutEvidenceCaching } from "./guardian-cache.ts";
import { publishGuardianObservation, runWithGuardianObservation } from "./guardian-observer.ts";
import type { GuardianSettings } from "./guardian-settings.ts";
import type { GuardianReviewRequest } from "./guardian-evidence.ts";
import type { ApprovalResult } from "./policy-types.ts";

type GuardianHost = Pick<ExtensionContext, "cwd" | "model" | "modelRegistry">;

const GUARDIAN_TIMEOUT_MS = 30_000;
const GUARDIAN_ABORT_GRACE_MS = 1_000;

export interface GuardianDefinition {
	systemPrompt: string;
	model: string;
	tools: string;
}

export interface GuardianReviewResult extends ApprovalResult {
	model?: string;
	usage?: Usage;
}

export interface RunAutoReviewerOptions {
	/** Profile-scoped override. When absent, guardian.md and Pi defaults apply. */
	settings?: GuardianSettings;
	/** The owning session supplies the live model registry, not its conversation. */
	host?: GuardianHost;
	/** Test seam for review lifecycle and timeout coverage. */
	sessionFactory?: (definition: GuardianDefinition, options: RunAutoReviewerOptions) => Promise<GuardianPromptSession>;
	/** Time budget override for a single review; defaults to GUARDIAN_TIMEOUT_MS. */
	timeoutMs?: number;
}

/** One isolated review invocation. */
export interface GuardianPromptSession {
	prompt(task: string): Promise<unknown>;
	abort(): Promise<void>;
	dispose?(): void;
	readonly messages: readonly GuardianMessage[];
	readonly model?: { provider: string; id: string };
}

type GuardianMessage = GuardianTranscriptMessage & { usage?: Usage };

/** Aggregate usage from assistant messages emitted by one guardian request. */
export function collectGuardianUsage(messages: readonly GuardianMessage[], startIndex = 0): Usage | undefined {
	const total: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let found = false;
	let hasCacheWrite1h = false;
	let cacheWrite1h = 0;
	let hasReasoning = false;
	let reasoning = 0;
	for (const message of messages.slice(Math.max(0, Math.floor(startIndex)))) {
		if (message.role !== "assistant" || !message.usage) continue;
		found = true;
		const usage = message.usage;
		total.input += finiteUsageNumber(usage.input);
		total.output += finiteUsageNumber(usage.output);
		total.cacheRead += finiteUsageNumber(usage.cacheRead);
		total.cacheWrite += finiteUsageNumber(usage.cacheWrite);
		total.totalTokens += finiteUsageNumber(usage.totalTokens);
		total.cost.input += finiteUsageNumber(usage.cost.input);
		total.cost.output += finiteUsageNumber(usage.cost.output);
		total.cost.cacheRead += finiteUsageNumber(usage.cost.cacheRead);
		total.cost.cacheWrite += finiteUsageNumber(usage.cost.cacheWrite);
		total.cost.total += finiteUsageNumber(usage.cost.total);
		if (typeof usage.cacheWrite1h === "number" && Number.isFinite(usage.cacheWrite1h)) {
			hasCacheWrite1h = true;
			cacheWrite1h += usage.cacheWrite1h;
		}
		if (typeof usage.reasoning === "number" && Number.isFinite(usage.reasoning)) {
			hasReasoning = true;
			reasoning += usage.reasoning;
		}
	}
	if (!found) return undefined;
	if (hasCacheWrite1h) total.cacheWrite1h = cacheWrite1h;
	if (hasReasoning) total.reasoning = reasoning;
	return total;
}

function finiteUsageNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function resolveGuardianPath(moduleUrl: string): string {
	return path.join(path.dirname(fileURLToPath(moduleUrl)), "guardian.md");
}

export function parseGuardianDefinition(content: string): GuardianDefinition {
	const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
	return {
		systemPrompt: body.trim(),
		model: frontmatter.model?.trim() ?? "",
		tools: frontmatter.tools?.trim() ?? "",
	};
}

// ── Review serialization ─────────────────────────────────────────────

let guardianReviewTail: Promise<void> = Promise.resolve();
let guardianUnavailableReason: string | undefined;

async function withGuardianReviewLock<T>(operation: () => Promise<T>): Promise<T> {
	const previous = guardianReviewTail;
	let release = () => {};
	guardianReviewTail = new Promise<void>((resolve) => { release = resolve; });
	await previous;
	try {
		return await operation();
	} finally {
		release();
	}
}

/** Wait for any in-flight isolated review to finish at the owning Pi session boundary. */
export function disposeAutoReviewer(): Promise<void> {
	return withGuardianReviewLock(async () => {});
}

/** An explicit Guardian model need not be in the main agent's model scope. */
export async function resolveGuardianModel(
	spec: string,
	modelRegistry: RefreshableModelLookup["modelRegistry"],
	defaultProvider?: string,
): Promise<Model<Api>> {
	try {
		return await resolveModelReference({ modelRegistry }, spec, {
			allowBareId: true,
			bareIdFallback: () => defaultProvider,
		});
	} catch (error) {
		if (!(error instanceof ModelReferenceError)) throw error;
		if (error.reason === "no-provider") {
			throw new Error(`guardian model "${spec}" has no provider and no default provider is configured`);
		}
		if (error.reason === "invalid") {
			throw new Error(`guardian model "${spec}" is not a valid model reference.`);
		}
		throw new Error(`guardian model not found: ${error.provider}/${error.modelId}`);
	}
}

async function getGuardianSession(
	definition: GuardianDefinition,
	options: RunAutoReviewerOptions,
): Promise<GuardianPromptSession> {
	if (options.sessionFactory) return options.sessionFactory(definition, options);
	const { host, settings } = options;
	if (!host) throw new Error("the host model registry is unavailable");
	const { modelRegistry } = host;
	const piSettings = SettingsManager.create(host.cwd);
	const defaultProvider = piSettings.getDefaultProvider();
	const defaultModelId = piSettings.getDefaultModel();
	const spec = settings ? `${settings.provider}/${settings.modelId}` : definition.model;
	const available = spec ? [] : modelRegistry.getAvailable();
	const selected = spec
		? await resolveGuardianModel(spec, modelRegistry, defaultProvider)
		: available.find((model) => model.provider === defaultProvider && model.id === defaultModelId)
			?? host.model ?? available[0];
	if (!selected) throw new Error("no Guardian model is available");
	if (settings && settings.contextWindow > selected.contextWindow) {
		throw new Error(
			`guardian context window ${settings.contextWindow} exceeds the catalogue maximum of ${selected.contextWindow}`,
		);
	}
	const model = settings ? { ...selected, contextWindow: settings.contextWindow } : selected;
	const reasoning = clampThinkingLevel(model, settings?.thinkingLevel
		?? piSettings.getModelThinkingLevel(model.provider, model.id)
		?? piSettings.getDefaultThinkingLevel() ?? "medium");
	const controller = new AbortController();
	const messages: AssistantMessage[] = [];
	let pending: Promise<void> | undefined;
	return {
		model,
		messages,
		prompt(task) {
			publishGuardianObservation({ type: "agent_start" });
			publishGuardianObservation({ type: "turn_start", turnIndex: 0, at: Date.now() });
			pending = modelRegistry.streamSimple(model, {
				systemPrompt: definition.systemPrompt,
				messages: [{ role: "user", content: task, timestamp: Date.now() }],
				tools: [guardianClassificationToolContract],
			}, {
				signal: controller.signal,
				sessionId: randomUUID(),
				transport: piSettings.getTransport(),
				thinkingBudgets: piSettings.getThinkingBudgets(),
				...piSettings.getProviderRetrySettings(),
				websocketConnectTimeoutMs: piSettings.getWebSocketConnectTimeoutMs(),
				reasoning: reasoning === "off" ? undefined : reasoning,
				onPayload(payload, requestModel) {
					const uncached = withoutEvidenceCaching(payload);
					publishGuardianObservation({ type: "request", provider: requestModel.provider,
						api: requestModel.api, model: requestModel.id, payload: uncached ?? payload });
					return uncached;
				},
				onResponse: ({ status }) => publishGuardianObservation({ type: "response", status }),
			}).result().then((message) => {
				messages.push(message);
				publishGuardianObservation({ type: "assistant", message });
			});
			return pending;
		},
		async abort() {
			controller.abort();
			if (pending) await withTimeout(pending.catch(() => {}), GUARDIAN_ABORT_GRACE_MS);
		},
	};
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Run the guardian LLM in-process to evaluate an action.
 * On timeout, provider failure, or an unparseable/absent response the result
 * is denied (fail closed), while any usage emitted by that request is retained.
 */
export async function runAutoReviewer(
	request: GuardianReviewRequest,
	options: RunAutoReviewerOptions = {},
	guardianPath = resolveGuardianPath(import.meta.url),
): Promise<GuardianReviewResult> {
	const task = composeGuardianTask(request);

	// Read guardian agent config
	let definition: GuardianDefinition;

	try {
		definition = parseGuardianDefinition(fs.readFileSync(guardianPath, "utf-8"));
		if (!definition.systemPrompt) {
			return { allowed: false, reason: "Guardian agent has no system prompt; blocked for safety." };
		}
	} catch {
		// Guardian not found or invalid — fail closed
		return { allowed: false, reason: "Guardian agent not found; blocked for safety." };
	}

	return withGuardianReviewLock(async () => {
	if (guardianUnavailableReason) {
		return { allowed: false, reason: guardianUnavailableReason };
	}
	const timeoutMs = options.timeoutMs ?? GUARDIAN_TIMEOUT_MS;
	let session: GuardianPromptSession | undefined;
	let startCount = 0;
	let sessionModel: string | undefined;
	const requestUsage = (): Usage | undefined => session ? collectGuardianUsage(session.messages, startCount) : undefined;
	const withRequestUsage = (result: ApprovalResult): GuardianReviewResult => {
		const usage = requestUsage();
		return {
			...result,
			...(sessionModel ? { model: sessionModel } : {}),
			...(usage ? { usage } : {}),
		};
	};

	try {
		session = await getGuardianSession(definition, options);
		const model = session.model;
		if (model) sessionModel = `${model.provider}/${model.id}`;
		startCount = session.messages.length;
		const observability = getObservabilityService();
		const observationSource: ObservabilitySource | undefined = observability.isActive()
			? { channel: "guardian", invocationId: randomUUID(), displayLabel: "Guardian" }
			: undefined;
		await runWithGuardianObservation(observationSource, () => withTimeout(session!.prompt(task), timeoutMs));

		return withRequestUsage(settleGuardianResponse(session!.messages.slice(startCount)));
	} catch (err: any) {
		if (err?.message && /timed out after/.test(err.message)) {
			// Do not start later reviews if an uncooperative provider leaves this
			// request alive: overlapping safety evaluations are not an acceptable
			// recovery mode. A process restart restores availability.
			try {
				await session?.abort();
			} catch (abortError) {
				guardianUnavailableReason = `Guardian abort failed after timeout; blocked for safety: ${abortError instanceof Error ? abortError.message : String(abortError)}`;
			}
			return withRequestUsage({
				allowed: false,
				reason: `Guardian timed out after ${timeoutMs / 1000}s; blocked for safety.`,
			});
		}
		return withRequestUsage({ allowed: false, reason: `Guardian error: ${err.message || String(err)}` });
	} finally {
		session?.dispose?.();
	}
	});
}
