import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecPolicyConfig } from "../_shared/command-policy.ts";
import { MAX_BATCH_CALLS } from "./guardian-batch.ts";
import type { GuardianReviewRequest } from "./guardian-evidence.ts";
import type { GuardianReviewResult } from "./guardian-runner.ts";
import { createPermissionEnforcementLifecycle } from "./permission-enforcement-lifecycle.ts";

const ALLOW_POLICY: ExecPolicyConfig = { rules: [], defaultAction: "allow" };
const TOOL = "mcp__jira__getIssue";

function createHarness(review: (request: GuardianReviewRequest) => GuardianReviewResult | Promise<GuardianReviewResult>) {
	const runGuardianReview = vi.fn(async (_host: object, request: GuardianReviewRequest) => review(request));
	const persistGuardianVerdict = vi.fn();
	const requestUserConfirmation = vi.fn(async () => false);
	const lifecycle = createPermissionEnforcementLifecycle<object>({
		loadMode: () => ({ mode: "auto-review", setAt: 0 }),
		saveMode: () => {},
		requestUserConfirmation,
		runGuardianReview,
		persistGuardianVerdict,
	});
	lifecycle.synchronizeSession({ cwd: "/workspace", resetTransientApprovals: true });
	const call = (input: unknown, options: { parent?: string; tool?: string; user?: string } = {}) => lifecycle.evaluate(
		{ toolName: options.tool ?? TOOL, input },
		{
			cwd: "/workspace",
			hasUI: true,
			execPolicy: ALLOW_POLICY,
			guardianContext: {
				conversation: { messages: [{ role: "user", text: options.user ?? "read the tickets" }], askUserInteractions: [] },
			},
			hostContext: {},
			...("parent" in options ? { parentToolCallId: options.parent } : { parentToolCallId: "script" }),
		},
	);
	/** Number of calls in each review, in order. */
	const reviewSizes = () => runGuardianReview.mock.calls.map(([, request]) => request.action.calls?.length ?? 1);
	return { lifecycle, call, runGuardianReview, persistGuardianVerdict, requestUserConfirmation, reviewSizes };
}

const settle = async <T>(calls: Promise<T>[]): Promise<T[]> => {
	const all = Promise.all(calls);
	await vi.runAllTimersAsync();
	return all;
};
const keys = (count: number) => Array.from({ length: count }, (_, index) => ({ key: `A-${index}` }));
const allow = (): GuardianReviewResult => ({ allowed: true, reason: "safe" });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("Guardian review of parallel calls", () => {
	it("reviews them together with every exact input and records one verdict", async () => {
		const harness = createHarness(allow);
		const outcomes = await settle(keys(3).map((input) => harness.call(input)));

		expect(outcomes).toEqual(Array(3).fill({ kind: "allowed", source: "guardian" }));
		expect(harness.reviewSizes()).toEqual([3]);
		const { action } = harness.runGuardianReview.mock.calls[0]![1];
		expect(action.triggers).toEqual(["mcp-tool"]);
		expect(action.calls!.map(({ description }) => /Input: (.*)/.exec(description)![1]))
			.toEqual(keys(3).map((input) => JSON.stringify(input)));
		expect(harness.persistGuardianVerdict).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ calls: 3 }));
	});

	it("reviews each call separately when the group is denied, and blocks only the bad one", async () => {
		const harness = createHarness(({ action }) =>
			JSON.stringify(action).includes("A-1") ? { allowed: false, reason: "unrelated" } : allow());
		const outcomes = await settle(keys(3).map((input) => harness.call(input)));

		expect(outcomes.map(({ kind }) => kind)).toEqual(["allowed", "blocked", "allowed"]);
		expect(outcomes[1]).toEqual({ kind: "blocked", reason: "unrelated", approvable: true });
		expect(harness.reviewSizes()).toEqual([3, 1, 1, 1]);
		expect(harness.lifecycle.approveLastDenied().kind).toBe("approved");
	});

	it("falls back to separate reviews without prompting when only the group review fails", async () => {
		const harness = createHarness(({ action }) => {
			if (action.calls) throw new Error("offline");
			return allow();
		});
		const outcomes = await settle(keys(2).map((input) => harness.call(input)));
		expect(outcomes.map(({ kind }) => kind)).toEqual(["allowed", "allowed"]);
		expect(harness.requestUserConfirmation).not.toHaveBeenCalled();
	});

	it("limits a group by call count and by evidence size", async () => {
		const byCount = createHarness(allow);
		await settle(keys(MAX_BATCH_CALLS + 5).map((input) => byCount.call(input)));
		expect(byCount.reviewSizes()).toEqual([MAX_BATCH_CALLS, 5]);

		const bySize = createHarness(allow);
		await settle(Array.from({ length: 6 }, () => bySize.call({ query: "x".repeat(1_900) })));
		expect(bySize.reviewSizes()).toEqual([3, 3]);
		expect(bySize.runGuardianReview.mock.calls.every(([, { action }]) => !action.descriptionTruncated)).toBe(true);
	});

	it("reviews dangerous commands and protected writes alone", async () => {
		const harness = createHarness(allow);
		await settle([
			harness.call({ key: "A-1" }),
			harness.call({ command: "rm -rf /workspace/build" }, { tool: "bash" }),
			harness.call({ path: "/workspace/.git/hooks/pre-commit", content: "x" }, { tool: "write" }),
			harness.call({ key: "A-2" }),
			harness.call({ key: "A-3" }),
		]);
		expect(harness.reviewSizes()).toEqual([1, 1, 1, 2]);
	});

	it("groups calls that arrive during a review, using the newest conversation", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const harness = createHarness(async () => {
			await gate;
			return allow();
		});
		const first = harness.call({ key: "A-0" });
		await vi.advanceTimersByTimeAsync(100);
		const later = [harness.call({ key: "A-1" }), harness.call({ key: "A-2" }, { user: "stop editing" })];
		release();
		await settle([first, ...later]);
		expect(harness.reviewSizes()).toEqual([1, 2]);
		expect(harness.runGuardianReview.mock.calls[1]![1].conversation.messages.at(-1)!.text).toBe("stop editing");
	});

	it("never groups calls of different scripts or calls the model made directly", async () => {
		const harness = createHarness(allow);
		await settle([
			harness.call({ key: "A-1" }, { parent: "one" }),
			harness.call({ key: "A-2" }, { parent: "two" }),
			harness.call({ key: "A-3" }, { parent: undefined }),
			harness.call({ key: "A-4" }, { parent: undefined }),
		]);
		expect(harness.reviewSizes()).toEqual([1, 1, 1, 1]);
	});
});
