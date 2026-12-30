import { describe, expect, it, vi } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { hasFooterPanelHost, setFooterPanel } from "../_shared/footer-panel.ts";
import { declareStatus } from "../_shared/status-registry.ts";
import { setMainAgentLongCache } from "../_shared/prompt-cache.ts";
import footerExtension from "./index.ts";

declareStatus({ id: "profile", style: "muted", order: 10, placement: "stats" });
declareStatus({ id: "approval-mode", style: "muted", order: 20, placement: "stats" });
declareStatus({ id: "plan", style: "accent", order: 30 });
declareStatus({ id: "plan-pending", style: "accent", order: 40 });
declareStatus({ id: "plan-runtime", style: "warning", order: 50 });
declareStatus({ id: "workflow", style: "accent", order: 60 });
declareStatus({ id: "side-mode", style: "accent", order: 70 });
declareStatus({ id: "advisor", style: "muted", order: 80, placement: "right" });
declareStatus({ id: "cache-effort", style: "muted", order: 90 });

interface FooterOptions {
	entries?: unknown[];
	model?: Record<string, unknown>;
	contextPercent?: number;
	clicks?: number[];
}

function renderFooter(
	statuses: ReadonlyMap<string, string>,
	width: number,
	theme: any = { fg: (_color: string, text: string) => text },
	options: FooterOptions = {},
): string[] {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const setFooter = vi.fn();
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		getThinkingLevel: () => "off",
	};
	const ctx = {
		ui: { setFooter },
		sessionManager: {
			getEntries: () => options.entries ?? [],
			getCwd: () => "/workspace",
			getSessionName: () => undefined,
		},
		getContextUsage: () => ({
			tokens: (options.contextPercent ?? 0) * 10,
			contextWindow: 1000,
			percent: options.contextPercent ?? 0,
		}),
		model: options.model ?? { id: "executor", provider: "test", contextWindow: 1000, reasoning: false },
	};

	footerExtension(pi as any);
	const sessionStart = handlers.get("session_start");
	if (!sessionStart) throw new Error("Footer extension did not register session_start.");
	void sessionStart({}, ctx);

	const factory = setFooter.mock.calls[0]?.[0];
	if (!factory) throw new Error("Footer extension did not install a footer.");
	const footerData = {
		onBranchChange: () => () => {},
		getGitBranch: () => null,
		getExtensionStatuses: () => statuses,
		getAvailableProviderCount: () => 1,
	};
	const footer = factory({ requestRender: () => {} }, theme, footerData);
	try {
		const lines = footer.render(width);
		for (const y of options.clicks ?? []) footer.handleMouse({ type: "click", button: "left", y });
		return lines;
	} finally {
		footer.dispose();
	}
}

describe("status footer", () => {
	it("passes clicks below its own rows to the panel, counted from the panel's first line", () => {
		const click = vi.fn(() => true);
		const remove = setFooterPanel({ render: () => ["a", "b"], click });
		try { renderFooter(new Map(), 40, undefined, { clicks: [0, 1, 2, 3] }); } finally { remove(); }
		expect(click.mock.calls).toEqual([[0], [1]]);
	});

	it("draws the footer panel beneath its own rows and hosts it only while installed", () => {
		const remove = setFooterPanel({ render: (width) => [hasFooterPanelHost() ? `panel ${width}` : "no host"] });
		try {
			const lines = renderFooter(new Map(), 40);
			expect(lines).toHaveLength(3);
			expect(lines[2]).toBe("panel 40");
			expect(hasFooterPanelHost()).toBe(false);
		} finally {
			remove();
		}
		expect(renderFooter(new Map(), 40)).toHaveLength(2);
	});

	it("orders extension statuses and uses one separator between them", () => {
		const lines = renderFooter(new Map([
			["plan", "plan"],
			["other", "other"],
			["approval-mode", "auto-review"],
			["profile", "openai"],
		]), 80);

		expect(lines[1]?.endsWith("  openai | auto-review")).toBe(true);
		expect(lines[2]).toBe("plan | other");
	});

	it("puts the model on the first row and profile and approval mode on the stats row", () => {
		const lines = renderFooter(new Map([
			["approval-mode", "auto-review"],
			["profile", "claude"],
		]), 60);

		expect(lines[0]).toBe("/workspace" + " ".repeat(60 - 10 - 8) + "executor");
		expect(lines[1]).toMatch(/^0\.0%\/1\.0k ░{10} +claude \| auto-review$/);
		expect(visibleWidth(lines[1] ?? "")).toBe(60);
		expect(lines).toHaveLength(2);
	});

	it("keeps the model and context stats whole on narrow terminals", () => {
		const lines = renderFooter(new Map([
			["approval-mode", "auto-review"],
			["profile", "claude"],
		]), 24);

		expect(lines[0]?.endsWith("executor")).toBe(true);
		expect(lines[1]?.startsWith("0.0%/1.0k ░░░░░░░░░░")).toBe(true);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(24);
	});

	it("orders plan-runtime, workflow, and side-mode explicitly", () => {
		const statusLine = renderFooter(new Map([
			["side-mode", "side mode"],
			["other", "other"],
			["workflow", "build · running · 1/3 agents"],
			["plan-runtime", "⟳ sandbox"],
			["plan", "plan"],
		]), 120)[2] ?? "";

		expect(statusLine).toBe("plan | ⟳ sandbox | build · running · 1/3 agents | side mode | other");
	});

	it("orders plan-pending between plan and plan-runtime", () => {
		const statusLine = renderFooter(new Map([
			["plan-runtime", "sandbox"],
			["plan-pending", "queued"],
			["plan", "plan"],
		]), 80)[2] ?? "";

		expect(statusLine).toBe("plan | queued | sandbox");
	});

	it("applies semantic styling per status key", () => {
		const colors = new Map<string, string>();
		const theme = {
			fg: (color: string, text: string) => {
				colors.set(color, (colors.get(color) ?? "") + text);
				return text;
			},
		};
		const statusLine = renderFooter(new Map([
			["plan", "plan"],
			["plan-runtime", "⟳ sandbox"],
			["workflow", "build"],
			["side-mode", "side mode"],
			["profile", "openai"],
			["advisor", "advisor(o/gpt-5.6-sol)"],
		]), 120, theme)[2] ?? "";

		expect(statusLine).toContain("plan");
		expect(colors.get("accent")).toContain("plan");
		expect(colors.get("accent")).toContain("build");
		expect(colors.get("accent")).toContain("side mode");
		expect(colors.get("warning")).toContain("⟳ sandbox");
		expect(colors.get("muted")).toContain("openai");
		expect(colors.get("muted")).toContain("advisor(o/gpt-5.6-sol)");
	});

	it("right-aligns the advisor status after other extension statuses", () => {
		const left = "plan";
		const advisor = "advisor(o/gpt-5.6-sol)";
		const width = 80;
		const lines = renderFooter(new Map([
			["advisor", advisor],
			["plan", left],
		]), width);

		const statusLine = lines[2] ?? "";
		expect(statusLine.endsWith(advisor)).toBe(true);
		expect(visibleWidth(statusLine)).toBe(width);
		expect(statusLine.slice(0, statusLine.length - advisor.length)).toContain(left);
	});

	it("right-aligns the advisor when it is the only extension status", () => {
		const advisor = "advisor(o/gpt-5.6-sol)";
		const width = 60;
		const statusLine = renderFooter(new Map([["advisor", advisor]]), width)[2] ?? "";

		expect(statusLine).toBe(" ".repeat(width - visibleWidth(advisor)) + advisor);
	});

	it("keeps non-advisor statuses left-aligned", () => {
		const statusLine = renderFooter(new Map([["plan", "plan · sandbox"]]), 80)[2] ?? "";

		expect(statusLine).toBe("plan · sandbox");
	});

	it("measures styled advisor text by visible width", () => {
		const advisor = "advisor(o/gpt-5.6-sol)";
		const styledAdvisor = `\u001b[35m${advisor}\u001b[39m`;
		const width = 80;
		const statusLine = renderFooter(new Map([["advisor", styledAdvisor]]), width)[2] ?? "";

		expect(visibleWidth(statusLine)).toBe(width);
		expect(stripTerminalSequences(statusLine).endsWith(advisor)).toBe(true);
	});

	it("does not exceed a narrow terminal width", () => {
		const width = 12;
		const statusLine = renderFooter(new Map([
			["advisor", "advisor(o/gpt-5.6-sol)"],
			["plan", "plan"],
		]), width)[2] ?? "";

		expect(visibleWidth(statusLine)).toBeLessThanOrEqual(width);
	});
});

describe("stats line", () => {
	const model = {
		id: "claude",
		provider: "anthropic",
		api: "anthropic-messages",
		contextWindow: 1000,
		reasoning: false,
		promptCache: { short: 300, long: 3600 },
	};
	const now = Date.UTC(2026, 0, 1, 12, 0, 0);

	function assistant(timestamp: number, usage: Record<string, number>, overrides: Record<string, unknown> = {}) {
		return {
			type: "message",
			id: `a${timestamp}`,
			timestamp: new Date(timestamp).toISOString(),
			message: { role: "assistant", provider: "anthropic", model: "claude", timestamp, usage, ...overrides },
		};
	}

	function statsLine(options: FooterOptions): string {
		vi.useFakeTimers();
		vi.setSystemTime(now);
		try {
			return (renderFooter(new Map(), 80, undefined, { model, ...options })[1] ?? "").trimEnd();
		} finally {
			vi.useRealTimers();
		}
	}

	it("shows context usage with a fill bar and no token or cost totals", () => {
		const line = statsLine({
			contextPercent: 42,
			entries: [assistant(now - 1000, { input: 5, output: 9, cacheRead: 0, cacheWrite: 0 })],
		});

		expect(line).toBe("42.0%/1.0k ████░░░░░░");
	});

	it("counts down from the latest cached request of the current model", () => {
		const line = statsLine({
			entries: [
				assistant(now - 200_000, { cacheRead: 0, cacheWrite: 100 }),
				assistant(now - 28_000, { cacheRead: 100, cacheWrite: 10 }),
				assistant(now - 1000, { cacheRead: 100 }, { model: "other" }),
			],
		});

		expect(line).toContain("░░░░░░░░░░ cache 4:32");
	});

	it.each([
		["openai", "openai-responses", "gpt-6.2-sol", true, "29:32"],
		["openai", "openai-responses", "gpt-5.5", false, "4:32"],
		["openai-codex", "openai-codex-responses", "gpt-5.6-sol", false, "4:32"],
	])("estimates cache expiry for %s/%s/%s without TTL metadata", (provider, api, id, supportsExplicitPromptCacheMode, remaining) => {
		const activeModel = { id, provider, api, contextWindow: 1000, reasoning: true, compat: { supportsExplicitPromptCacheMode } };
		const touch = { provider, model: id };
		const hit = assistant(now - 28_000, { cacheRead: 1024, cacheWrite: 0 }, touch);
		const miss = assistant(now - 1000, { cacheRead: 0, cacheWrite: 0, input: 2048 }, touch);
		expect(statsLine({ model: activeModel, entries: [hit, miss] })).toContain(`cache ~${remaining}`);
		expect(statsLine({ model: activeModel, entries: [miss] })).not.toContain("cache");
	});

	it("prefers the declared TTL and distinguishes elapsed estimates from confirmed expiry", () => {
		const activeModel = { id: "gpt-5.5", provider: "openai", api: "openai-responses", contextWindow: 1000 };
		const hit = assistant(now - 301_000, { cacheRead: 1024 }, { provider: "openai", model: activeModel.id });
		expect(statsLine({ model: { ...activeModel, promptCache: { short: 600, long: 600 } }, entries: [hit] }))
			.toContain("cache 4:59");
		expect(statsLine({ model: activeModel, entries: [hit] })).toContain("cache estimate elapsed");
		expect(statsLine({ model: { ...activeModel, provider: "proxy" }, entries: [{ ...hit, message: { ...hit.message, provider: "proxy" } }] }))
			.not.toContain("cache");
	});

	it("counts cache-warming refreshes as cache touches", () => {
		const line = statsLine({
			entries: [
				assistant(now - 290_000, { cacheWrite: 100 }),
				{
					type: "usage",
					id: "w",
					timestamp: new Date(now - 10_000).toISOString(),
					kind: "cache_warm",
					provider: "anthropic",
					model: "claude",
					usage: { cacheRead: 100 },
				},
			],
		});

		expect(line).toContain("cache 4:50");
	});

	it("counts down from an hour when session-long-cache upgrades the model", () => {
		setMainAgentLongCache(true);
		try {
			expect(statsLine({ entries: [assistant(now - 600_000, { cacheRead: 100, cacheWrite: 10, cacheWrite1h: 10 })] }))
				.toContain("cache 50:00");
			// The last write before the extension loaded was a 5-minute one.
			expect(statsLine({ entries: [assistant(now - 600_000, { cacheRead: 100, cacheWrite: 10, cacheWrite1h: 0 })] }))
				.toContain("cache expired");
		} finally {
			setMainAgentLongCache(false);
		}
	});

	it("reports an expired cache and omits the timer when nothing was cached", () => {
		expect(statsLine({ entries: [assistant(now - 301_000, { cacheWrite: 100 })] })).toContain("cache expired");
		expect(statsLine({ entries: [assistant(now - 1000, { input: 100 })] })).not.toContain("cache");
	});
});
