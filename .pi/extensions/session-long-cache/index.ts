import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setMainAgentLongCache, supportsLongCacheUpgrade } from "../_shared/prompt-cache.ts";
import { withLongCacheTtl } from "./long-cache.ts";

/**
 * One-hour prompt cache for the main agent only.
 *
 * PI_CACHE_RETENTION=long would move every request in the process to the
 * 1-hour tier. This extension leaves it unset and upgrades only the main
 * agent's Anthropic requests, through `before_provider_request`, which pi
 * fires for the session's own agent. Everything else keeps 5 minutes:
 * subagents run as `--no-extensions` children that load only their tool
 * extensions, the Guardian's session loads no extensions, and the advisor
 * and other direct provider calls never pass through this hook.
 *
 * Pi times its idle cache warming for the 5-minute tier, which the 1-hour
 * cache makes redundant, so warming stops for upgraded models. The footer and
 * pre-expiry compaction read the shared flag (`_shared/prompt-cache.ts`) and
 * count down from 1 hour.
 */
export default function sessionLongCache(pi: ExtensionAPI): void {
	setMainAgentLongCache(true);

	pi.on("session_start", () => {
		setMainAgentLongCache(true);
	});
	pi.on("session_shutdown", () => {
		setMainAgentLongCache(false);
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!supportsLongCacheUpgrade(ctx.model)) return undefined;
		return withLongCacheTtl(event.payload);
	});

	pi.on("cache_warming_decision", (_event, ctx) => {
		if (!supportsLongCacheUpgrade(ctx.model)) return undefined;
		return { action: "stop" as const };
	});
}
