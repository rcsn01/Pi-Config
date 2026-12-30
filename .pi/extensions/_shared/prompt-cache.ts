import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { asRecord } from "./usage.ts";

/**
 * Prompt-cache lifetimes as the main agent sees them.
 *
 * Pi picks one retention tier per process (PI_CACHE_RETENTION, default
 * "short"). The session-long-cache extension upgrades only the main agent's
 * Anthropic requests to the 1-hour tier and records that here, so the footer
 * and pre-expiry compaction count down from the lifetime the main agent
 * actually asked for. Extensions load with fresh module copies, so the flag
 * lives on `globalThis` under a `Symbol.for` key.
 */

export type CacheRetention = "short" | "long";

interface CacheModel {
	provider: string;
	id: string;
}

const LONG_CACHE_KEY = Symbol.for("pi-config.main-agent-long-cache");

interface LongCacheState {
	enabled: boolean;
}

function longCacheState(): LongCacheState {
	const host = globalThis as typeof globalThis & { [LONG_CACHE_KEY]?: LongCacheState };
	host[LONG_CACHE_KEY] ??= { enabled: false };
	return host[LONG_CACHE_KEY];
}

/** Set by session-long-cache while it is loaded in this process. */
export function setMainAgentLongCache(enabled: boolean): void {
	longCacheState().enabled = enabled;
}

/**
 * Whether session-long-cache upgrades the main agent's requests for `model`:
 * the Anthropic Messages API, long retention not turned off in the model's
 * compat, and a declared lifetime for the long tier.
 */
export function supportsLongCacheUpgrade(model: unknown): boolean {
	const record = asRecord(model);
	if (record?.api !== "anthropic-messages") return false;
	if (asRecord(record.compat)?.supportsLongCacheRetention === false) return false;
	const seconds = asRecord(record.promptCache)?.long;
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0;
}

/** Pi's retention for every request in this process: PI_CACHE_RETENTION, default "short". */
export function processCacheRetention(env: NodeJS.ProcessEnv = process.env): CacheRetention {
	return env.PI_CACHE_RETENTION === "long" ? "long" : "short";
}

/** Retention the main agent's requests for `model` ask for. */
export function mainAgentCacheRetention(model: unknown, env: NodeJS.ProcessEnv = process.env): CacheRetention {
	if (processCacheRetention(env) === "long") return "long";
	return longCacheState().enabled && supportsLongCacheUpgrade(model) ? "long" : "short";
}

/**
 * Lifetime of a cache entry written with `retention`, from the model's
 * `promptCache` tiers as pi-ai's `getPromptCacheTtlMs` reads them. Undefined
 * when the model declares no lifetime for that tier.
 */
export function promptCacheTtlMs(model: unknown, retention: CacheRetention): number | undefined {
	const seconds = asRecord(asRecord(model)?.promptCache)?.[retention];
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

interface CacheTouch {
	/** Start time (ms since epoch) of the request. */
	at: number;
	/**
	 * Tier of the request's cache write, when it wrote and the provider says
	 * which tier (Anthropic reports `cacheWrite1h`). Undefined for reads only.
	 */
	written?: CacheRetention;
}

function cacheTouch(usage: unknown, at: number): CacheTouch | undefined {
	const record = asRecord(usage);
	const read = Number(record?.cacheRead) || 0;
	const write = Number(record?.cacheWrite) || 0;
	if (read + write <= 0) return undefined;
	const longWrite = record?.cacheWrite1h;
	if (write <= 0 || typeof longWrite !== "number") return { at };
	return { at, written: longWrite >= write ? "long" : "short" };
}

/**
 * The latest request for `model` that read or wrote the prompt cache: an
 * assistant message or a cache-warming refresh. Each such request resets the
 * provider's cache lifetime. Entries are append-only, so the last match is the
 * latest request on any branch.
 */
function lastCacheTouch(entries: readonly SessionEntry[], model: CacheModel): CacheTouch | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = asRecord(entries[index]);
		if (entry?.type === "message") {
			const message = asRecord(entry.message);
			if (message?.role !== "assistant") continue;
			if (message.provider !== model.provider || message.model !== model.id) continue;
			if (typeof message.timestamp !== "number") continue;
			const touch = cacheTouch(message.usage, message.timestamp);
			if (touch) return touch;
		} else if (entry?.type === "usage" && entry.kind === "cache_warm") {
			if (entry.provider !== model.provider || entry.model !== model.id) continue;
			const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (!Number.isFinite(time)) continue;
			const touch = cacheTouch(entry.usage, time);
			if (touch) return touch;
		}
	}
	return undefined;
}

export interface CacheExpiry {
	/** Start time of the latest request that read or wrote the cache. */
	touchedAt: number;
	ttlMs: number;
	retention: CacheRetention;
	estimated?: true;
}

/**
 * When the main agent's cache for `model` expires: the latest cache touch
 * plus the lifetime of its tier. A write the provider reports as 5-minute
 * (for example the last request before session-long-cache loaded) keeps the
 * 5-minute lifetime; otherwise the main agent's current retention applies.
 * Display callers may supply an estimate when no lifetime is declared.
 */
export function mainAgentCacheExpiry(
	entries: readonly SessionEntry[],
	model: CacheModel,
	env: NodeJS.ProcessEnv = process.env,
	estimatedTtlMs?: number,
): CacheExpiry | undefined {
	const touch = lastCacheTouch(entries, model);
	if (!touch) return undefined;
	const retention = touch.written ?? mainAgentCacheRetention(model, env);
	const ttlMs = promptCacheTtlMs(model, retention);
	if (ttlMs !== undefined) return { touchedAt: touch.at, ttlMs, retention };
	if (estimatedTtlMs !== undefined) return { touchedAt: touch.at, ttlMs: estimatedTtlMs, retention, estimated: true };
	return undefined;
}
