/** Pi adapter for one Guardian review execution. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runAutoReviewer, type GuardianReviewResult } from "./guardian-runner.ts";
import type { GuardianReviewRequest } from "./guardian-evidence.ts";
import type { GuardianSettings } from "./guardian-settings.ts";

export async function runGuardianReview(
	ctx: ExtensionContext,
	settings: GuardianSettings | undefined,
	request: GuardianReviewRequest,
): Promise<GuardianReviewResult> {
	return runAutoReviewer(request, { settings, host: ctx });
}
