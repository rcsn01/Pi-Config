/**
 * Child-only extension that applies the configured subagent context window.
 *
 * Pi has no launch option for a model's context window, so the parent passes it
 * through this extension's flag and the child replaces its model before the
 * first prompt. The window drives compaction and overflow detection.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveModelContext } from "../_shared/model-selection.ts";

export const CONTEXT_WINDOW_FLAG = "subagent-context-window";

export default function childContextWindowExtension(pi: ExtensionAPI): void {
	pi.registerFlag(CONTEXT_WINDOW_FLAG, {
		description: "Context window in tokens for this subagent",
		type: "string",
	});

	pi.on("session_start", async (_event, ctx) => {
		const flag = pi.getFlag(CONTEXT_WINDOW_FLAG);
		const model = ctx.model;
		if (flag === undefined || !model) return;
		const requested = Number(flag);
		if (!Number.isInteger(requested) || requested <= 0) {
			throw new Error(`--${CONTEXT_WINDOW_FLAG} must be a positive integer, received ${String(flag)}.`);
		}

		// One global setting can cover models of different sizes, so never claim
		// more than the model has. Virtual models may declare no window (0).
		const maximum = resolveModelContext(model).contextWindow;
		const contextWindow = maximum > 0 ? Math.min(requested, maximum) : requested;
		if (contextWindow === model.contextWindow) return;

		// setModel resets thinking to Pi's per-model or global default.
		const thinkingLevel = pi.getThinkingLevel();
		await pi.setModel({ ...model, contextWindow });
		if (pi.getThinkingLevel() !== thinkingLevel) pi.setThinkingLevel(thinkingLevel);
	});
}
