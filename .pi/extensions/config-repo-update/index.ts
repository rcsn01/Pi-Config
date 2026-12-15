import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRepoUpdater, type RepoUpdater } from "./git.ts";

// Linked projects share .pi through a symlink. Follow the installed source, not ctx.cwd.
const REPO_ROOT = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "../../..");

export function createRepoUpdateExtension(root = REPO_ROOT, updater: RepoUpdater = createRepoUpdater(root)) {
	return (pi: ExtensionAPI): void => {
		let active: Promise<void> | undefined;
		let controller = new AbortController();
		let startupChecked = false;

		const run = (ctx: ExtensionContext, manual: boolean): Promise<void> => {
			if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return Promise.resolve();
			if (active) {
				if (manual) ctx.ui.notify("Pi-Config update check is already running.", "info");
				return active;
			}
			const signal = controller.signal;
			active = (async () => {
				try {
					if (manual) ctx.ui.notify("Fetching Pi-Config origin…", "info");
					const result = await updater.check(signal);
					if (signal.aborted) return;
					if (result.kind === "skipped") {
						if (manual) ctx.ui.notify(result.reason, "warning");
						return;
					}
					const snapshot = result.snapshot;
					if (snapshot.behind === 0) {
						if (manual) ctx.ui.notify(snapshot.ahead > 0
							? `Pi-Config ${snapshot.branch} includes origin and is ${snapshot.ahead} commit(s) ahead. Nothing to pull.`
							: `Pi-Config ${snapshot.branch} is up to date with origin.`, "info");
						return;
					}
					if (snapshot.ahead > 0) {
						ctx.ui.notify(`Pi-Config ${snapshot.branch} has diverged from origin (${snapshot.ahead} ahead, ${snapshot.behind} behind). Resolve it manually; no merge or rebase was attempted.`, "warning");
						return;
					}
					if (!snapshot.clean || snapshot.operation) {
						ctx.ui.notify(`Pi-Config ${snapshot.branch} is ${snapshot.behind} commit(s) behind origin, but has local changes or an unfinished Git operation. Resolve them, then run /update-repo. Nothing was pulled or stashed.`, "warning");
						return;
					}
					const approved = await ctx.ui.confirm("Update Pi-Config?",
						`${root}\n\n${snapshot.branch} is ${snapshot.behind} commit(s) behind ${snapshot.target.replace("refs/remotes/", "")} at ${snapshot.targetHead.slice(0, 12)}.\n\nPull these updates by fast-forward only? No merge commit, rebase, or stash will be created.`,
						{ signal });
					if (!approved || signal.aborted) return;
					await updater.pull(snapshot, signal);
					if (!signal.aborted) ctx.ui.notify("Pi-Config updated. Run /reload to load updated extensions, skills, and settings.", "info");
				} catch (error) {
					if (!signal.aborted) ctx.ui.notify(`Pi-Config update failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
			})().finally(() => { active = undefined; });
			return active;
		};

		pi.on("session_start", (event, ctx) => {
			if (controller.signal.aborted) controller = new AbortController();
			if (event.reason !== "startup" || startupChecked) return;
			startupChecked = true;
			// Don't block startup or send a model-facing message for this maintenance task.
			void run(ctx, false);
		});
		pi.on("session_shutdown", async () => {
			controller.abort();
			await active;
		});
		pi.registerCommand("update-repo", {
			description: "Fetch Pi-Config origin and offer a clean fast-forward update",
			handler: async (_args, ctx) => { await run(ctx, true); },
		});
	};
}

export default createRepoUpdateExtension();
