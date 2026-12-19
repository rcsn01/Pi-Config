import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_KEEP_RECENT_TOKENS,
	evaluateExpiryCompaction,
	expiryMarginMs,
	latestRequest,
	readExpirySettings,
	pricesForRetention,
	registerExpiryCompaction,
} from "./expiry-compaction.ts";
import { setMainAgentLongCache } from "../_shared/prompt-cache.ts";

// Opus-class prices in dollars per million tokens.
const PRICES = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const TTL_MS = 300_000;

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function settingsFile(value: unknown): string {
	const root = mkdtempSync(join(tmpdir(), "expiry-compaction-"));
	roots.push(root);
	const path = join(root, "settings.json");
	writeFileSync(path, JSON.stringify(value));
	return path;
}

describe("evaluateExpiryCompaction", () => {
	it("compacts a large context because a cold rewrite costs far more than the cached read", () => {
		const decision = evaluateExpiryCompaction({
			promptTokens: 400_000,
			fixedPromptTokens: 30_000,
			keepRecentTokens: 20_000,
			prices: PRICES,
		});
		// 400k cached read $0.20 + 1k input $0.005 + 8k output $0.20.
		expect(decision.compactCost).toBeCloseTo(0.405);
		// (400k - 54k) rewritten at $6.25/M.
		expect(decision.savedOnReturn).toBeCloseTo(2.1625);
		expect(decision.expectedSavings).toBeCloseTo(0.5 * 2.1625 - 0.405);
		expect(decision.compact).toBe(true);
	});

	it("leaves a small context alone", () => {
		expect(evaluateExpiryCompaction({
			promptTokens: 100_000,
			fixedPromptTokens: 30_000,
			keepRecentTokens: 20_000,
			prices: PRICES,
		}).compact).toBe(false);
	});

	it("never saves anything when the context is no larger than what compaction keeps", () => {
		const decision = evaluateExpiryCompaction({
			promptTokens: 40_000,
			fixedPromptTokens: 30_000,
			keepRecentTokens: 20_000,
			prices: PRICES,
		});
		expect(decision.savedOnReturn).toBe(0);
		expect(decision.compact).toBe(false);
	});

	it("does not compact without prices", () => {
		expect(evaluateExpiryCompaction({
			promptTokens: 900_000,
			fixedPromptTokens: 0,
			keepRecentTokens: 0,
			prices: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}).compact).toBe(false);
	});

	it("prices a miss as input when the model has no cache-write price", () => {
		const decision = evaluateExpiryCompaction({
			promptTokens: 400_000,
			fixedPromptTokens: 30_000,
			keepRecentTokens: 20_000,
			prices: { ...PRICES, cacheWrite: 0 },
		});
		expect(decision.savedOnReturn).toBeCloseTo(346_000 * 5 / 1_000_000);
	});
});

describe("expiryMarginMs", () => {
	it("is half of pi's pre-expiry refresh margin", () => {
		expect(expiryMarginMs(300_000)).toBe(15_000);
		expect(expiryMarginMs(3_600_000)).toBe(180_000);
		expect(expiryMarginMs(20_000)).toBe(5_000);
	});
});

describe("latestRequest", () => {
	it("reads the prompt size of the latest assistant message", () => {
		expect(latestRequest([
			assistantEntry(1, 1_000),
			{ type: "message", message: { role: "user", content: "hi" } },
			assistantEntry(2, 400_000),
		] as any)).toEqual({ provider: "anthropic", model: "claude-opus-5-5", promptTokens: 400_000 });
	});

	it("returns undefined when the branch was compacted after the latest request", () => {
		expect(latestRequest([assistantEntry(1, 400_000), { type: "compaction" }] as any)).toBeUndefined();
	});
});

describe("readExpirySettings", () => {
	it("is on by default and uses pi's default kept tail", () => {
		expect(readExpirySettings(settingsFile({}))).toEqual({ enabled: true, keepRecentTokens: DEFAULT_KEEP_RECENT_TOKENS });
	});

	it("reads the opt-out and compaction.keepRecentTokens", () => {
		expect(readExpirySettings(settingsFile({
			sessionCompaction: { expiryCompaction: false },
			compaction: { keepRecentTokens: 30_000 },
		}))).toEqual({ enabled: false, keepRecentTokens: 30_000 });
	});

	it("keeps the defaults when the file cannot be read", () => {
		const path = settingsFile({});
		writeFileSync(path, "{not json");
		expect(readExpirySettings(path).enabled).toBe(true);
	});
});

function assistantEntry(timestamp: number, promptTokens: number, model = "claude-opus-5-5"): any {
	return {
		type: "message",
		message: {
			role: "assistant",
			provider: "anthropic",
			model,
			timestamp,
			usage: { input: 100, cacheRead: promptTokens - 1_100, cacheWrite: 1_000, output: 500 },
		},
	};
}

function warmEntry(timestamp: number): any {
	return {
		type: "usage",
		kind: "cache_warm",
		provider: "anthropic",
		model: "claude-opus-5-5",
		timestamp: new Date(timestamp).toISOString(),
		usage: { cacheRead: 400_000, cacheWrite: 0 },
	};
}

function harness(options: { promptTokens?: number; settings?: unknown; api?: string } = {}) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	let now = 1_000_000;
	let timer: { callback: () => void; at: number } | undefined;
	let idle = true;
	const entries: any[] = [assistantEntry(now, options.promptTokens ?? 400_000)];
	const compactions: Array<(result?: any, error?: unknown) => void> = [];
	let compacting = false;
	const notify = vi.fn();
	const ctx: any = {
		hasUI: true,
		model: {
			provider: "anthropic",
			id: "claude-opus-5-5",
			api: options.api ?? "test-api",
			cost: PRICES,
			promptCache: { short: TTL_MS / 1000, long: 3600 },
		},
		isIdle: () => idle,
		hasPendingMessages: () => false,
		getSystemPrompt: () => "x".repeat(40_000),
		sessionManager: { getEntries: () => entries, getBranch: () => entries },
		ui: { notify },
	};
	const pi: any = {
		on: (event: string, handler: (event: any, ctx: any) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		getAllTools: () => [{ name: "read", description: "Read", parameters: { type: "object" } }],
		getActiveTools: () => ["read"],
	};
	registerExpiryCompaction(pi, {
		isCompacting: () => compacting,
		compact: (_ctx, done) => compactions.push(done),
	}, {
		settingsPath: settingsFile(options.settings ?? {}),
		env: {},
		now: () => now,
		setTimer: (callback, delayMs) => {
			timer = { callback, at: now + delayMs };
			return timer;
		},
		clearTimer: (cleared) => {
			if (timer === cleared) timer = undefined;
		},
	});
	const emit = (event: string, payload: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(event) ?? []) handler({ type: event, ...payload }, ctx);
	};
	return {
		ctx,
		entries,
		compactions,
		notify,
		emit,
		get timerAt() { return timer?.at; },
		get now() { return now; },
		setIdle(value: boolean) { idle = value; },
		setCompacting(value: boolean) { compacting = value; },
		/** Advance the clock to `at` and fire the timer if it is due. */
		advanceTo(at: number) {
			now = at;
			if (timer && timer.at <= now) {
				const due = timer;
				timer = undefined;
				due.callback();
			}
		},
	};
}

const START = 1_000_000;
const FIRE_AT = START + TTL_MS - 15_000;

describe("registerExpiryCompaction", () => {
	it("arms after the run settles and compacts just before the cache expires", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		expect(h.timerAt).toBe(FIRE_AT);

		h.advanceTo(FIRE_AT);
		expect(h.compactions).toHaveLength(1);

		h.compactions[0]!({ usage: { cacheRead: 399_000, cost: { total: 0.31 } } });
		expect(h.notify).toHaveBeenCalledWith(
			"Compacted before the prompt cache expired: saves ~$2.29 on your next message (cost $0.31).",
			"info",
		);
	});

	it("lets pi's cache refresh run and re-arms from the refreshed entry", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		const warmAt = START + 270_000;
		h.advanceTo(warmAt);
		h.emit("cache_warming_decision", { action: "warm", warmCost: 0.2, missCost: 2.3, continuationProbability: 0.15 });
		expect(h.timerAt).toBe(warmAt + 15_000);

		h.entries.push(warmEntry(warmAt + 2_000));
		h.advanceTo(warmAt + 15_000);
		expect(h.compactions).toHaveLength(0);
		expect(h.timerAt).toBe(warmAt + 2_000 + TTL_MS - 15_000);
	});

	it("compacts when pi said it would refresh but no refresh landed", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(START + 270_000);
		h.emit("cache_warming_decision", { action: "warm", warmCost: 0.2, missCost: 2.3, continuationProbability: 0.15 });
		h.advanceTo(START + 285_000);
		expect(h.compactions).toHaveLength(1);
	});

	it("does nothing when the timer fires after the cache is effectively gone", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(START + TTL_MS - 4_000);
		expect(h.compactions).toHaveLength(0);
		expect(h.timerAt).toBeUndefined();
	});

	it("disarms when a run starts or the session compacts", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.emit("agent_start");
		expect(h.timerAt).toBeUndefined();
		h.emit("agent_settled", { aborted: false });
		h.emit("session_compact");
		expect(h.timerAt).toBeUndefined();
	});

	it("waits for an open dialog to close while the cache is still warm", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.emit("ui_prompt_start", { kind: "select" });
		h.advanceTo(FIRE_AT);
		expect(h.compactions).toHaveLength(0);

		h.advanceTo(FIRE_AT + 5_000);
		h.emit("ui_prompt_end", { kind: "select" });
		expect(h.compactions).toHaveLength(1);
	});

	it("skips while the agent is busy or another compaction runs", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.setCompacting(true);
		h.advanceTo(FIRE_AT);
		expect(h.compactions).toHaveLength(0);

		const other = harness();
		other.emit("agent_settled", { aborted: false });
		other.setIdle(false);
		other.advanceTo(FIRE_AT);
		expect(other.compactions).toHaveLength(0);
	});

	it("skips a context that is too small to pay off", () => {
		const h = harness({ promptTokens: 100_000 });
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(FIRE_AT);
		expect(h.compactions).toHaveLength(0);
	});

	it("respects sessionCompaction.expiryCompaction: false", () => {
		const h = harness({ settings: { sessionCompaction: { expiryCompaction: false } } });
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(FIRE_AT);
		expect(h.compactions).toHaveLength(0);
	});

	it("skips when the model changed since the cached request", () => {
		const h = harness();
		h.entries.push(assistantEntry(START, 400_000, "claude-sonnet-5-5"));
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(FIRE_AT);
		expect(h.compactions).toHaveLength(0);
	});

	it("turns itself off for the session when a compaction misses the cache", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(FIRE_AT);
		h.compactions[0]!({ usage: { cacheRead: 0, cost: { total: 2.1 } } });
		expect(h.notify).toHaveBeenCalledWith(expect.stringContaining("did not read the prompt cache"), "warning");

		h.entries.push(assistantEntry(FIRE_AT + 1_000, 400_000));
		h.emit("agent_settled", { aborted: false });
		expect(h.timerAt).toBeUndefined();

		h.emit("session_start", { reason: "new" });
		expect(h.timerAt).toBeDefined();
	});

	it("reports a failed compaction", () => {
		const h = harness();
		h.emit("agent_settled", { aborted: false });
		h.advanceTo(FIRE_AT);
		h.compactions[0]!(undefined, new Error("boom"));
		expect(h.notify).toHaveBeenCalledWith("Pre-expiry compaction failed: boom", "warning");
	});

	describe("with session-long-cache", () => {
		afterEach(() => setMainAgentLongCache(false));
		const LONG_TTL_MS = 3_600_000;

		it("times the check against the 1-hour lifetime and ignores pi's 5-minute refreshes", () => {
			setMainAgentLongCache(true);
			const h = harness({ api: "anthropic-messages" });
			h.emit("agent_settled", { aborted: false });
			const fireAt = START + LONG_TTL_MS - expiryMarginMs(LONG_TTL_MS);
			expect(h.timerAt).toBe(fireAt);

			h.advanceTo(START + 270_000);
			h.emit("cache_warming_decision", { action: "warm", warmCost: 0.2, missCost: 2.3, continuationProbability: 0.15 });
			expect(h.timerAt).toBe(fireAt);

			h.advanceTo(fireAt);
			expect(h.compactions).toHaveLength(1);
		});

		it("keeps the 5-minute lifetime for models it does not upgrade", () => {
			setMainAgentLongCache(true);
			const h = harness();
			h.emit("agent_settled", { aborted: false });
			expect(h.timerAt).toBe(FIRE_AT);
		});
	});
});

describe("pricesForRetention", () => {
	it("prices 1-hour writes at twice the input price", () => {
		expect(pricesForRetention(PRICES, "long")).toEqual({ ...PRICES, cacheWrite: 10 });
		expect(pricesForRetention(PRICES, "short")).toBe(PRICES);
	});
});
