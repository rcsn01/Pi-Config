import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../_shared/settings-document.ts";

function withoutMarker(block: unknown): unknown {
	if (!isRecord(block) || !("cache_control" in block)) return block;
	const { cache_control: _marker, ...rest } = block;
	return rest;
}

/**
 * The payload without prompt-cache markers on its messages, or undefined when
 * there are none. Every review is a new session, so nothing reads its evidence
 * back from the cache, and writing it there costs more than plain input. The
 * markers on the system prompt and tool stay: every review shares those.
 */
export function withoutEvidenceCaching(payload: unknown): Record<string, unknown> | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
	let changed = false;
	const messages = payload.messages.map((message: unknown) => {
		if (!isRecord(message) || !Array.isArray(message.content)) return message;
		const content = message.content.map(withoutMarker);
		if (content.every((block, index) => block === (message.content as unknown[])[index])) return message;
		changed = true;
		return { ...message, content };
	});
	return changed ? { ...payload, messages } : undefined;
}

export function guardianCacheExtension(pi: ExtensionAPI): void {
	pi.on("before_provider_request", (event) => withoutEvidenceCaching(event.payload));
}
