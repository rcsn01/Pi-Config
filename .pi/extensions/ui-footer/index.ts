import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import * as path from "node:path";
import { attachFooterPanelHost, clickFooterPanel, renderFooterPanel } from "../_shared/footer-panel.ts";
import { getStatusRegistry, type StatusPlacement, type StatusRegistry } from "../_shared/status-registry.ts";
import { normalizeContextUsage } from "../_shared/usage.ts";
import { mainAgentCacheExpiry } from "../_shared/prompt-cache.ts";
import { formatRemaining } from "./cache-timer.ts";

const CONTEXT_BAR_WIDTH = 10;
const CACHE_WARNING_MS = 60_000;

function formatContextBar(percent: number): string {
	const filled = Math.min(CONTEXT_BAR_WIDTH, Math.max(0, Math.round((percent / 100) * CONTEXT_BAR_WIDTH)));
	return "█".repeat(filled) + "░".repeat(CONTEXT_BAR_WIDTH - filled);
}

type CacheTimer = { label: string; remainingMs: number };

function openAICacheEstimateMs(model: NonNullable<ExtensionContext["model"]>): number | undefined {
	// https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime
	// Responses models with explicit caching default to 30 minutes. Older in-memory
	// caches typically last 5–10 minutes; use the low end when the tier is unknown.
	if (model.provider === "openai" && model.api === "openai-responses") {
		const compat = model.compat;
		const explicit = compat && "supportsExplicitPromptCacheMode" in compat && compat.supportsExplicitPromptCacheMode === true;
		return (explicit ? 30 : 5) * 60_000;
	}
	// Legacy Codex does not report its retention tier either.
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses") return 5 * 60_000;
	return undefined;
}

/** Countdown for the current model; undefined until a cache read or write is reported. */
function cacheTimer(ctx: ExtensionContext, now: number): CacheTimer | undefined {
	if (!ctx.model) return undefined;
	const expiry = mainAgentCacheExpiry(ctx.sessionManager.getEntries(), ctx.model, undefined, openAICacheEstimateMs(ctx.model));
	if (!expiry) return undefined;
	const remainingMs = expiry.touchedAt + expiry.ttlMs - now;
	const label = remainingMs > 0
		? `cache ${expiry.estimated ? "~" : ""}${formatRemaining(remainingMs)}`
		: expiry.estimated ? "cache estimate elapsed" : "cache expired";
	return { remainingMs, label };
}

function sanitizeStatusText(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

/** Sanitized, styled, ordered extension statuses joined per footer placement. */
function groupStatuses(
	statuses: ReadonlyMap<string, string>,
	theme: Theme,
	registry: StatusRegistry,
): Record<StatusPlacement, string> {
	const groups: Record<StatusPlacement, string[]> = { left: [], right: [], stats: [] };
	const entries = Array.from(statuses.entries())
		.sort(([left], [right]) => (registry.order(left) - registry.order(right)) || left.localeCompare(right));
	for (const [key, raw] of entries) {
		const text = sanitizeStatusText(raw);
		if (text) groups[registry.placement(key)].push(theme.fg(registry.style(key), text));
	}
	return { left: groups.left.join(" | "), right: groups.right.join(" | "), stats: groups.stats.join(" | ") };
}

/**
 * One footer row with `left` at the start and `right` flush with the end,
 * separated by at least two spaces. When both do not fit, the `keep` side
 * stays whole and the other side is truncated or dropped.
 */
function alignRow(left: string, right: string, width: number, ellipsis: string, keep: "left" | "right"): string {
	if (width <= 0) return "";
	if (!right) return truncateToWidth(left, width, ellipsis);
	if (!left) {
		const rightText = truncateToWidth(right, width, ellipsis);
		return " ".repeat(width - visibleWidth(rightText)) + rightText;
	}

	let leftText: string;
	let rightText: string;
	if (keep === "right") {
		rightText = truncateToWidth(right, width, ellipsis);
		const available = width - visibleWidth(rightText) - 2;
		if (available <= 0) return " ".repeat(width - visibleWidth(rightText)) + rightText;
		leftText = truncateToWidth(left, available, ellipsis);
	} else {
		leftText = truncateToWidth(left, width, ellipsis);
		const available = width - visibleWidth(leftText) - 2;
		if (available <= 0) return leftText;
		rightText = truncateToWidth(right, available, ellipsis);
	}
	return leftText + " ".repeat(width - visibleWidth(leftText) - visibleWidth(rightText)) + rightText;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;

	const resolvedCwd = path.resolve(cwd);
	const resolvedHome = path.resolve(home);
	const relativeToHome = path.relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeToHome));

	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${path.sep}${relativeToHome}`;
}

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
		const detachPanelHost = attachFooterPanelHost();
		/** Footer rows above the panel in the last render. */
		let ownRows = 0;
		// The cache countdown changes every second without any session event, so
		// re-render whenever its label changes.
		let lastCacheLabel = cacheTimer(ctx, Date.now())?.label;
		const ticker = setInterval(() => {
			const label = cacheTimer(ctx, Date.now())?.label;
			if (label === lastCacheLabel) return;
			lastCacheLabel = label;
			tui.requestRender();
		}, 1000);
		ticker.unref?.();

		return {
			dispose() {
				clearInterval(ticker);
				unsubscribeBranch();
				detachPanelHost();
			},
			invalidate() {},
			render(width: number): string[] {
				let pwd = formatCwd(ctx.sessionManager.getCwd());
				const branch = footerData.getGitBranch();
				if (branch) pwd = `${pwd} (${branch})`;

				const sessionName = ctx.sessionManager.getSessionName();
				if (sessionName) pwd = `${pwd} • ${sessionName}`;

				const statsParts: string[] = [];
				const contextUsage = normalizeContextUsage(ctx.getContextUsage(), ctx.model?.contextWindow);
				const contextPercentValue = contextUsage.percent ?? 0;
				const contextPercent = contextUsage.percent !== null
					? contextPercentValue.toFixed(1)
					: "?";
				const contextDisplay = `${contextPercent === "?" ? "?" : `${contextPercent}%`}/${formatTokens(contextUsage.contextWindow)} ${formatContextBar(contextPercentValue)}`;
				statsParts.push(
					contextPercentValue > 90
						? theme.fg("error", contextDisplay)
						: contextPercentValue > 70
							? theme.fg("warning", contextDisplay)
							: contextDisplay,
				);

				const cache = cacheTimer(ctx, Date.now());
				if (cache) {
					statsParts.push(
						cache.remainingMs > 0 && cache.remainingMs <= CACHE_WARNING_MS
							? theme.fg("warning", cache.label)
							: cache.label,
					);
				}

				const statsLeft = theme.fg("dim", statsParts.join(" "));

				const modelName = ctx.model?.id || "no-model";
				let modelLabel = modelName;
				if (ctx.model?.reasoning) {
					const thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : "off";
					modelLabel = thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
				}
				if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
					const withProvider = `(${ctx.model.provider}) ${modelLabel}`;
					if (visibleWidth(pwd) + 2 + visibleWidth(withProvider) <= width) modelLabel = withProvider;
				}

				const ellipsis = theme.fg("dim", "...");
				const statuses = groupStatuses(footerData.getExtensionStatuses(), theme, getStatusRegistry());
				const lines = [
					alignRow(theme.fg("dim", pwd), theme.fg("dim", modelLabel), width, ellipsis, "right"),
					alignRow(statsLeft, statuses.stats, width, ellipsis, "left"),
				];
				if (statuses.left || statuses.right) {
					lines.push(alignRow(statuses.left, statuses.right, width, ellipsis, "right"));
				}

				ownRows = lines.length;
				return [...lines, ...renderFooterPanel(width, theme)];
			},
			handleMouse(event: TuiMouseEvent) {
				if (event.type !== "click" || event.button !== "left" || event.y < ownRows) return undefined;
				return clickFooterPanel(event.y - ownRows) ? { handled: true } : undefined;
			},
		};
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => installFooter(pi, ctx));
	pi.on("session_tree", async (_event, ctx) => installFooter(pi, ctx));
}
