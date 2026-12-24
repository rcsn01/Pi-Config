/**
 * Groups Guardian reviews of calls that one tool, usually a codemode script,
 * starts in parallel. Reviews run one at a time, so without grouping a script
 * with 20 parallel MCP calls waits for 20 reviews in a row.
 *
 * A group is only ever approved as a whole. Anything else (a denial, an error,
 * an unrecorded verdict) sends each call through its own review, so grouping
 * cannot block a call or prompt the user where a separate review would not.
 */
import type { GuardianReviewRequest } from "./guardian-evidence.ts";
import type { GuardianTrigger } from "./policy-types.ts";

export const MAX_BATCH_CALLS = 20;
/** Same evidence size as one action may have, so grouping never truncates a call. */
export const MAX_BATCH_CHARS = 8_000;
/** Long enough for calls started together to arrive; short next to a review. */
const COLLECT_MS = 25;

/** Concerns serious enough that the call always gets a review of its own. */
const REVIEWED_ALONE: ReadonlySet<GuardianTrigger> = new Set([
	"dangerous",
	"protected-path",
	"repository-snapshot-removal",
]);

function canShareReview({ action }: GuardianReviewRequest): boolean {
	return !action.descriptionTruncated && !action.triggers.some((trigger) => REVIEWED_ALONE.has(trigger));
}

/** One request that lists every call. The newest request has the most complete conversation. */
function combineRequests(requests: readonly GuardianReviewRequest[]): GuardianReviewRequest {
	return {
		...requests.at(-1)!,
		action: {
			title: `${requests.length} parallel tool calls`,
			description: "One script started these calls together. Each entry in `calls` is a separate action.",
			descriptionTruncated: false,
			triggers: [...new Set(requests.flatMap(({ action }) => action.triggers))],
			calls: requests.map(({ action }) => ({
				title: action.title,
				description: action.description,
				triggers: action.triggers,
			})),
		},
	};
}

interface PendingReview<Host, Outcome> {
	readonly host: Host;
	readonly request: GuardianReviewRequest;
	readonly resolve: (outcome: Outcome) => void;
}

/** Remove the next group from the front of the queue; always at least one review. */
function takeBatch<Host, Outcome>(queue: PendingReview<Host, Outcome>[]): PendingReview<Host, Outcome>[] {
	let count = 0;
	let chars = 0;
	for (const { request } of queue) {
		if (count === MAX_BATCH_CALLS || !canShareReview(request)) break;
		chars += request.action.description.length;
		if (chars > MAX_BATCH_CHARS) break;
		count++;
	}
	return queue.splice(0, Math.max(1, count));
}

/**
 * `review` performs and records one review and must not reject. The returned
 * function groups requests that share a key while they wait.
 */
export function createGuardianBatcher<Host, Outcome>(
	review: (host: Host, request: GuardianReviewRequest) => Promise<Outcome>,
	isApproved: (outcome: Outcome) => boolean,
): (key: string, host: Host, request: GuardianReviewRequest) => Promise<Outcome> {
	const queues = new Map<string, PendingReview<Host, Outcome>[]>();

	async function settle(batch: readonly PendingReview<Host, Outcome>[]): Promise<void> {
		if (batch.length > 1) {
			const outcome = await review(batch.at(-1)!.host, combineRequests(batch.map(({ request }) => request)));
			if (isApproved(outcome)) {
				for (const { resolve } of batch) resolve(outcome);
				return;
			}
		}
		for (const { host, request, resolve } of batch) resolve(await review(host, request));
	}

	async function drain(key: string, queue: PendingReview<Host, Outcome>[]): Promise<void> {
		while (queue.length > 0) {
			await new Promise((resolve) => setTimeout(resolve, COLLECT_MS));
			await settle(takeBatch(queue));
		}
		queues.delete(key);
	}

	return (key, host, request) => new Promise((resolve) => {
		const pending = { host, request, resolve };
		const queue = queues.get(key);
		if (queue) {
			queue.push(pending);
			return;
		}
		const created = [pending];
		queues.set(key, created);
		void drain(key, created);
	});
}
