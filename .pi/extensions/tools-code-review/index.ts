/**
 * Code Review Extension - Recreates Codex's `/review` feature
 *
 * Commands:
 *   /review                  - Open review preset picker
 *   /review base <branch>    - Review against a base branch
 *   /review uncommitted      - Review uncommitted changes
 *   /review commit [sha]     - Review a specific commit
 *   /review <instructions>   - Custom review instructions
 *
 * No model-facing tool: the command sends a review request naming the git
 * command that produces the diff, and the agent runs it with bash.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ReviewRequest =
	| { action: "base"; branch: string }
	| { action: "uncommitted" }
	| { action: "commit"; sha: string }
	| { action: "custom"; instructions: string };

const REVIEW_CHECKLIST = `Cover:
1. Summary: what changed and why (infer intent from the code)
2. Correctness: bugs, logic errors, off-by-one, race conditions, edge cases
3. Design: coupling, separation of concerns, duplication
4. Security: injection, auth/authz, exposed secrets, unsafe patterns
5. Performance: N+1 queries, unnecessary allocations, blocking operations
6. Naming and style
7. Testing: missing tests and gaps for changed paths
8. Documentation: missing or outdated docs for public APIs
9. Overall risk: low / medium / high / critical

Reference file paths and line numbers, and suggest concrete fixes.`;

export function buildReviewRequest(request: ReviewRequest): string {
	switch (request.action) {
		case "base":
			return `Review the changes on this branch against \`${request.branch}\`. Get the diff with \`git diff ${request.branch}...HEAD\`.\n\n${REVIEW_CHECKLIST}`;
		case "uncommitted":
			return `Review all uncommitted changes. Get them with \`git status --short\` and \`git diff HEAD\`, and read untracked files.\n\n${REVIEW_CHECKLIST}`;
		case "commit":
			return `Review commit \`${request.sha}\`. Get it with \`git show --format=fuller ${request.sha}\`.\n\n${REVIEW_CHECKLIST}`;
		case "custom":
			return `Review the code with focus on: ${request.instructions}. Start from the working tree changes (\`git status --short\`, \`git diff HEAD\`).\n\n${REVIEW_CHECKLIST}`;
	}
}

export default function (pi: ExtensionAPI) {
	const send = (request: ReviewRequest) => pi.sendUserMessage(buildReviewRequest(request));

	pi.registerCommand("review", {
		description: "Review code - base branch, uncommitted changes, commit, or custom",
		handler: async (args, ctx) => {
			const trimmed = (args || "").trim();

			if (!trimmed) {
				if (!ctx.hasUI) {
					ctx.ui.notify(
						"/review base <branch> | /review uncommitted | /review commit [sha] | /review <instructions>",
						"info",
					);
					return;
				}

				const choice = await ctx.ui.select("Choose review type", [
					"Review against base branch (PR review)",
					"Review uncommitted changes (working tree)",
					"Review a specific commit",
					"Custom review with instructions",
				]);

				if (!choice) return;

				if (choice.includes("base branch")) {
					try {
						const { stdout } = await pi.exec("git", [
							"branch", "--format=%(refname:short)",
						]);
						const branches = stdout.split("\n").map((b) => b.trim()).filter(Boolean);
						if (branches.length === 0) {
							ctx.ui.notify("No branches found.", "warning");
							return;
						}
						const branch = await ctx.ui.select("Select base branch", branches);
						if (!branch) return;
						send({ action: "base", branch });
					} catch {
						ctx.ui.notify("Not a git repository.", "warning");
					}
				} else if (choice.includes("uncommitted")) {
					send({ action: "uncommitted" });
				} else if (choice.includes("commit")) {
					try {
						const { stdout } = await pi.exec("git", [
							"log", "--oneline", "-20",
						]);
						const commits = stdout.split("\n").map((c) => c.trim()).filter(Boolean);
						if (commits.length === 0) {
							ctx.ui.notify("No commits found.", "warning");
							return;
						}
						const commit = await ctx.ui.select("Select commit to review", commits);
						if (!commit) return;
						send({ action: "commit", sha: commit.split(" ")[0] });
					} catch {
						ctx.ui.notify("Not a git repository.", "warning");
					}
				} else if (choice.includes("Custom")) {
					const instructions = await ctx.ui.input("What should the review focus on?");
					if (!instructions) return;
					send({ action: "custom", instructions });
				}
				return;
			}

			const parts = trimmed.split(/\s+/);
			const subcmd = parts[0];
			const rest = parts.slice(1).join(" ");

			switch (subcmd) {
				case "base":
					if (!rest) {
						ctx.ui.notify("Usage: /review base <branch-name>", "warning");
						return;
					}
					send({ action: "base", branch: rest });
					break;
				case "uncommitted":
					send({ action: "uncommitted" });
					break;
				case "commit":
					send({ action: "commit", sha: rest || "HEAD" });
					break;
				default:
					send({ action: "custom", instructions: trimmed });
					break;
			}
		},
	});
}
