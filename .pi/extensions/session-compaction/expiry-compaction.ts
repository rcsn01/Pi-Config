import type {
	CompactionResult,
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	mainAgentCacheExpiry,
	mainAgentCacheRetention,
	processCacheRetention,
	promptCacheTtlMs,
	type CacheRetention,
} from "../_shared/prompt-cache.ts";
import { isRecord, PROJECT_SETTINGS_PATH, readSettingsDocument } from "../_shared/settings-document.ts";
import { asRecord } from "../_shared/usage.ts";

/**
 * Pre-expiry compaction.
 *
 * When the session is idle and the prompt cache is about to expire for good,
 * compact while the cache is still warm if that makes the next message cheaper.
 * The cache-aware summarizer replays the cached prefix, so compacting costs a
 * cache read of the context; skipping it means the next message rewrites the
 * whole context to the cache. Pi's own idle cache warming runs first: the check
 * fires only after the last refresh pi would send. When session-long-cache
 * puts the main agent on the 1-hour cache, the check times against that
 * lifetime and prices the rewrite at the 1-hour write rate.
 */

/** Chance that the user sends another message in this session after it goes idle. */
export const RETURN_PROBABILITY = 0.5;
/** Compact only when it is expected to save at least this many dollars (pi's cache-warming bar). */
export const MINIMUM_EXPECTED_SAVINGS = 0.05;
/** Estimated output of a compaction request: the summary plus reasoning. */
export const SUMMARY_OUTPUT_TOKENS = 8_000;
/** Estimated size of the summary once it is part of the context. */
export const SUMMARY_CONTEXT_TOKENS = 4_000;
/** Estimated uncached input of a compaction request: the summary instructions. */
export const INSTRUCTION_TOKENS = 1_000;
/** Pi's default `compaction.keepRecentTokens`. */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
/** Below this much remaining cache lifetime a compaction request may arrive after expiry. */
export const MINIMUM_LEAD_MS = 5_000;

/** Prices in dollars per million tokens, as in `model.cost`. */
export interface ModelPrices {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ExpiryCompactionInputs {
	/** Prompt size of the latest request: input plus cache read and write tokens. */
	promptTokens: number;
	/** System prompt and tool definitions, which survive compaction. */
	fixedPromptTokens: number;
	keepRecentTokens: number;
	prices: ModelPrices;
}

export interface ExpiryCompactionDecision {
	compact: boolean;
	/** Price of the compaction request, paid whether or not the user returns. */
	compactCost: number;
	/** How much cheaper the next message's cache write is after compaction. */
	savedOnReturn: number;
	/** `RETURN_PROBABILITY * savedOnReturn - compactCost`. */
	expectedSavings: number;
}

function dollars(tokens: number, pricePerMillion: number): number {
	return (tokens * pricePerMillion) / 1_000_000;
}

/**
 * Prices with the cache-write rate of `retention`: Anthropic bills 1-hour
 * writes at twice the input price, as pi-ai's cost calculation does.
 */
export function pricesForRetention(prices: ModelPrices, retention: CacheRetention): ModelPrices {
	return retention === "long" && prices.input > 0 ? { ...prices, cacheWrite: prices.input * 2 } : prices;
}

/** Decide whether compacting before the cache expires pays for itself. */
export function evaluateExpiryCompaction(inputs: ExpiryCompactionInputs): ExpiryCompactionDecision {
	const { promptTokens, prices } = inputs;
	// Mirror pi's cache-warming economics: models without a cache-write price bill a miss as input.
	const writePrice = prices.cacheWrite > 0 ? prices.cacheWrite : prices.input;
	const tokensAfter = Math.min(
		promptTokens,
		inputs.fixedPromptTokens + inputs.keepRecentTokens + SUMMARY_CONTEXT_TOKENS,
	);
	const savedOnReturn = dollars(promptTokens - tokensAfter, writePrice);
	const compactCost =
		dollars(promptTokens, prices.cacheRead) +
		dollars(INSTRUCTION_TOKENS, prices.input) +
		dollars(SUMMARY_OUTPUT_TOKENS, prices.output);
	const expectedSavings = RETURN_PROBABILITY * savedOnReturn - compactCost;
	const economicsAvailable = promptTokens > 0 && writePrice > 0;
	return {
		compact: economicsAvailable && expectedSavings >= MINIMUM_EXPECTED_SAVINGS,
		compactCost,
		savedOnReturn,
		expectedSavings,
	};
}

/**
 * How long before expiry the check runs: half of the head start pi gives its
 * own refresh (`max(10% of the TTL, 10 s)`), so a refresh always lands first.
 */
export function expiryMarginMs(ttlMs: number): number {
	return Math.floor(Math.max(ttlMs * 0.1, 10_000) / 2);
}

interface LatestRequest {
	provider: string;
	model: string;
	promptTokens: number;
}

/**
 * The latest assistant request on the branch, or undefined when the branch was
 * compacted after it (the cached prefix no longer matches the context).
 */
export function latestRequest(branch: readonly SessionEntry[]): LatestRequest | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = asRecord(branch[index]);
		if (entry?.type === "compaction") return undefined;
		if (entry?.type !== "message") continue;
		const message = asRecord(entry.message);
		if (message?.role !== "assistant") continue;
		const usage = asRecord(message.usage);
		const promptTokens =
			(Number(usage?.input) || 0) + (Number(usage?.cacheRead) || 0) + (Number(usage?.cacheWrite) || 0);
		if (typeof message.provider !== "string" || typeof message.model !== "string") return undefined;
		return { provider: message.provider, model: message.model, promptTokens };
	}
	return undefined;
}

interface ExpirySettings {
	enabled: boolean;
	keepRecentTokens: number;
}

/** `sessionCompaction.expiryCompaction: false` turns the feature off; unreadable settings keep the defaults. */
export function readExpirySettings(settingsPath: string): ExpirySettings {
	let document: Record<string, unknown> = {};
	try {
		document = readSettingsDocument(settingsPath);
	} catch {
		// Keep the defaults.
	}
	const own = isRecord(document.sessionCompaction) ? document.sessionCompaction : {};
	const compaction = isRecord(document.compaction) ? document.compaction : {};
	const keep = compaction.keepRecentTokens;
	return {
		enabled: own.expiryCompaction !== false,
		keepRecentTokens: typeof keep === "number" && Number.isFinite(keep) && keep >= 0 ? keep : DEFAULT_KEEP_RECENT_TOKENS,
	};
}

function formatDollars(value: number): string {
	return `$${value.toFixed(2)}`;
}

export interface ExpiryCompactionHost {
	/** True while any extension-owned compaction runs. */
	isCompacting(): boolean;
	/** Start a compaction; `done` runs once with its result or error. */
	compact(ctx: ExtensionContext, done: (result?: CompactionResult, error?: unknown) => void): void;
}

export interface ExpiryCompactionOptions {
	settingsPath?: string;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	setTimer?: (callback: () => void, delayMs: number) => unknown;
	clearTimer?: (timer: unknown) => void;
}

export function registerExpiryCompaction(
	pi: ExtensionAPI,
	host: ExpiryCompactionHost,
	options: ExpiryCompactionOptions = {},
): void {
	const settingsPath = options.settingsPath ?? PROJECT_SETTINGS_PATH;
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now;
	const setTimer = options.setTimer ?? ((callback: () => void, delayMs: number) => {
		const timer = setTimeout(callback, delayMs);
		timer.unref?.();
		return timer;
	});
	const clearTimer = options.clearTimer ?? ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));

	let timer: unknown;
	let openPrompts = 0;
	/** Set when a compaction did not read the cache, so the cost model does not hold. */
	let disabledForSession = false;

	const disarm = (): void => {
		if (timer !== undefined) clearTimer(timer);
		timer = undefined;
	};
	const armAt = (ctx: ExtensionContext, at: number): void => {
		disarm();
		timer = setTimer(() => {
			timer = undefined;
			check(ctx);
		}, Math.max(0, at - now()));
	};

	const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning"): void => {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	};

	function fixedPromptTokens(ctx: ExtensionContext): number {
		const byName = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
		const tools = pi.getActiveTools().flatMap((name) => {
			const tool = byName.get(name);
			return tool ? [{ name: tool.name, description: tool.description, parameters: tool.parameters }] : [];
		});
		return Math.ceil((ctx.getSystemPrompt().length + JSON.stringify(tools).length) / 4);
	}

	function compactNow(ctx: ExtensionContext, retention: CacheRetention): void {
		if (!ctx.isIdle() || ctx.hasPendingMessages() || openPrompts > 0 || host.isCompacting()) return;
		const model = ctx.model;
		if (!model) return;
		const settings = readExpirySettings(settingsPath);
		if (!settings.enabled) return;
		const request = latestRequest(ctx.sessionManager.getBranch());
		if (!request || request.provider !== model.provider || request.model !== model.id) return;

		const decision = evaluateExpiryCompaction({
			promptTokens: request.promptTokens,
			fixedPromptTokens: fixedPromptTokens(ctx),
			keepRecentTokens: settings.keepRecentTokens,
			prices: pricesForRetention(model.cost, retention),
		});
		if (!decision.compact) return;

		host.compact(ctx, (result, error) => {
			if (error !== undefined) {
				notify(ctx, `Pre-expiry compaction failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
				return;
			}
			const cacheRead = result?.usage?.cacheRead ?? 0;
			if (cacheRead < request.promptTokens / 2) {
				disabledForSession = true;
				notify(
					ctx,
					"Pre-expiry compaction did not read the prompt cache, so it cost more than expected. It is off for the rest of this session.",
					"warning",
				);
				return;
			}
			const cost = result?.usage?.cost?.total ?? decision.compactCost;
			notify(
				ctx,
				`Compacted before the prompt cache expired: saves ~${formatDollars(decision.savedOnReturn)} on your next message (cost ${formatDollars(cost)}).`,
				"info",
			);
		});
	}

	/** Arm the timer for the current cache entry, or compact when its last moment has come. */
	function check(ctx: ExtensionContext): void {
		if (disabledForSession) return;
		const model = ctx.model;
		if (!model) return;
		const expiry = mainAgentCacheExpiry(ctx.sessionManager.getEntries(), model, env);
		if (!expiry) return;

		const expiresAt = expiry.touchedAt + expiry.ttlMs;
		const fireAt = expiresAt - expiryMarginMs(expiry.ttlMs);
		const current = now();
		if (current < fireAt) {
			armAt(ctx, fireAt);
			return;
		}
		// The timer ran late (for example after sleep): the cache is gone or nearly so.
		if (current > expiresAt - MINIMUM_LEAD_MS) return;
		compactNow(ctx, expiry.retention);
	}

	pi.on("session_start", (_event, ctx) => {
		disarm();
		openPrompts = 0;
		disabledForSession = false;
		check(ctx);
	});
	pi.on("agent_start", () => disarm());
	pi.on("agent_settled", (_event, ctx) => check(ctx));
	pi.on("model_select", (_event, ctx) => check(ctx));
	pi.on("session_compact", () => disarm());
	// Pi is about to refresh the cache. Look again once the refresh has had time
	// to land; if it did not happen, the cache is in its last moments.
	pi.on("cache_warming_decision", (event, ctx) => {
		if (event.action !== "warm" || !ctx.isIdle() || disabledForSession || !ctx.model) return;
		// session-long-cache stops pi's refreshes, which pi times for its own tier.
		if (mainAgentCacheRetention(ctx.model, env) !== processCacheRetention(env)) return;
		const ttlMs = promptCacheTtlMs(ctx.model, processCacheRetention(env));
		if (ttlMs === undefined) return;
		armAt(ctx, now() + expiryMarginMs(ttlMs));
	});
	pi.on("ui_prompt_start", () => {
		openPrompts++;
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		openPrompts = Math.max(0, openPrompts - 1);
		if (openPrompts === 0) check(ctx);
	});
	pi.on("session_shutdown", () => {
		disarm();
		openPrompts = 0;
	});
}
