/**
 * Rewrites an Anthropic Messages payload so every prompt-cache marker asks for
 * the 1-hour lifetime. Pi already places the markers (system prompt, last
 * tool, last message block); this only adds `ttl: "1h"` to them. All markers
 * change together because Anthropic rejects a 1-hour marker after a 5-minute
 * one.
 */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upgradeMarker(marker: unknown): unknown {
	if (!isRecord(marker) || marker.type !== "ephemeral") return marker;
	if (marker.ttl !== undefined && marker.ttl !== "5m") return marker;
	return { ...marker, ttl: "1h" };
}

/** Copy-on-write walk: unchanged subtrees keep their identity. */
function upgrade(value: unknown): unknown {
	if (Array.isArray(value)) {
		let copy: unknown[] | undefined;
		value.forEach((item, index) => {
			const next = upgrade(item);
			if (next === item) return;
			copy ??= value.slice();
			copy[index] = next;
		});
		return copy ?? value;
	}
	if (!isRecord(value)) return value;
	let copy: JsonRecord | undefined;
	for (const [key, child] of Object.entries(value)) {
		const next = key === "cache_control" ? upgradeMarker(child) : upgrade(child);
		if (next === child) continue;
		copy ??= { ...value };
		copy[key] = next;
	}
	return copy ?? value;
}

/**
 * The payload with 1-hour cache markers, or undefined when it is not an
 * Anthropic Messages payload or has no marker to change. Undefined keeps pi's
 * payload as it is.
 */
export function withLongCacheTtl(payload: unknown): JsonRecord | undefined {
	if (!isRecord(payload) || typeof payload.model !== "string" || !Array.isArray(payload.messages)) return undefined;
	const next = upgrade(payload);
	return next === payload ? undefined : (next as JsonRecord);
}
