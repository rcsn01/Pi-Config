import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { asRecord } from "../_shared/usage.ts";

interface CacheModel {
	provider: string;
	id: string;
}

function cachedTokens(usage: unknown): number {
	const record = asRecord(usage);
	const read = Number(record?.cacheRead) || 0;
	const write = Number(record?.cacheWrite) || 0;
	return read + write;
}

/**
 * Start time (ms since epoch) of the latest request for `model` that read or
 * wrote the prompt cache: an assistant message or a cache-warming refresh.
 * Each such request resets the provider's cache lifetime. Entries are
 * append-only, so the last match is the latest request on any branch.
 */
export function lastCacheTouchMs(entries: readonly SessionEntry[], model: CacheModel): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = asRecord(entries[index]);
		if (entry?.type === "message") {
			const message = asRecord(entry.message);
			if (message?.role !== "assistant") continue;
			if (message.provider !== model.provider || message.model !== model.id) continue;
			if (cachedTokens(message.usage) <= 0) continue;
			if (typeof message.timestamp === "number") return message.timestamp;
		} else if (entry?.type === "usage" && entry.kind === "cache_warm") {
			if (entry.provider !== model.provider || entry.model !== model.id) continue;
			if (cachedTokens(entry.usage) <= 0) continue;
			const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (Number.isFinite(time)) return time;
		}
	}
	return undefined;
}

/**
 * Lifetime of the cache entry a request writes, mirroring pi-ai's
 * `getPromptCacheTtlMs`: the model's `promptCache` tier for the retention set
 * by PI_CACHE_RETENTION (default "short"). Undefined when the model declares
 * no lifetime for that tier.
 */
export function promptCacheTtlMs(model: unknown, env: NodeJS.ProcessEnv = process.env): number | undefined {
	const retention = env.PI_CACHE_RETENTION === "long" ? "long" : "short";
	const seconds = asRecord(asRecord(model)?.promptCache)?.[retention];
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

export function formatRemaining(ms: number): string {
	const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}
