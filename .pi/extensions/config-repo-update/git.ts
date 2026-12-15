import { access, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { collectGitFacts, runGit, type GitRunOptions } from "../_shared/git.ts";

export interface RepoSnapshot {
	branch: string;
	head: string;
	target: string;
	targetHead: string;
	/** Used for revalidation only; never display URLs that may contain credentials. */
	origin: string;
	ahead: number;
	behind: number;
	clean: boolean;
	operation: boolean;
}

export type RepoCheck = { kind: "checked"; snapshot: RepoSnapshot } | { kind: "skipped"; reason: string };

export interface RepoUpdater {
	check(signal: AbortSignal): Promise<RepoCheck>;
	pull(snapshot: RepoSnapshot, signal: AbortSignal): Promise<void>;
}

const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

export function createRepoUpdater(root: string): RepoUpdater {
	async function git(args: string[], signal: AbortSignal, allowFailure = false) {
		try {
			return await runGit(root, args, { signal, allowFailure, timeoutMs: 30_000 });
		} catch (error) {
			if (signal.aborted) throw error;
			// Git errors can include authenticated URLs. Keep notices credential-free.
			throw new Error(`Git ${args.includes("fetch") ? "fetch" : "operation"} failed. Check Pi-Config's repository, origin connectivity, and authentication.`);
		}
	}

	async function inspect(signal: AbortSignal, fetch: boolean): Promise<RepoCheck> {
		const options: GitRunOptions = { signal };
		const facts = await collectGitFacts(root, options);
		if (!facts.isRepository || !facts.root || await realpath(facts.root) !== await realpath(root)) {
			return { kind: "skipped", reason: "The extension is not installed at the root of a Pi-Config Git checkout." };
		}
		if (!facts.branch || !facts.head) return { kind: "skipped", reason: "Pi-Config has a detached or unborn HEAD. Check out a branch first." };
		const origin = await git(["remote", "get-url", "origin"], signal, true);
		if (origin.exitCode !== 0) return { kind: "skipped", reason: "Pi-Config has no origin remote." };

		const upstream = await git(["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", `refs/heads/${facts.branch}`], signal);
		const [remote, remoteRef] = upstream.stdout.trim().split("\0");
		if (remote && remote !== "origin") return { kind: "skipped", reason: `Pi-Config branch ${facts.branch} tracks a remote other than origin. No update was applied.` };
		if (remote && !remoteRef?.startsWith("refs/heads/")) return { kind: "skipped", reason: "Pi-Config's origin upstream is not a branch." };
		const target = `refs/remotes/origin/${remote ? remoteRef!.slice("refs/heads/".length) : facts.branch}`;
		if (fetch) await git(["-c", "credential.interactive=false", "fetch", "--quiet", "--no-tags", "--prune", "origin"], signal);
		const revision = await git(["rev-parse", "--verify", `${target}^{commit}`], signal, true);
		if (revision.exitCode !== 0) return { kind: "skipped", reason: `No matching origin branch for Pi-Config branch ${facts.branch}.` };
		const targetHead = revision.stdout.trim();
		const counts = await git(["rev-list", "--left-right", "--count", `${facts.head}...${targetHead}`], signal);
		const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
		if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind) || ahead! < 0 || behind! < 0) throw new Error("Invalid Git ahead/behind counts.");
		let operation = false;
		for (const name of OPERATIONS) {
			const location = await git(["rev-parse", "--git-path", name], signal);
			try {
				await access(resolve(root, location.stdout.trim()));
				operation = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		return { kind: "checked", snapshot: {
			branch: facts.branch, head: facts.head, target, targetHead,
			origin: origin.stdout.trim(), ahead: ahead!, behind: behind!, clean: facts.clean, operation,
		} };
	}

	return {
		check: (signal) => inspect(signal, true),
		async pull(expected, signal) {
			// The user can edit files, switch branches, or change origin while the dialog is open.
			const current = await inspect(signal, false);
			if (current.kind !== "checked") throw new Error("Pi-Config changed during confirmation. Run /update-repo again.");
			const actual = current.snapshot;
			if ((["branch", "head", "target", "targetHead", "origin"] as const).some((key) => actual[key] !== expected[key])) {
				throw new Error("Pi-Config changed during confirmation. Run /update-repo again.");
			}
			if (!actual.clean || actual.operation || actual.ahead > 0 || actual.behind === 0) {
				throw new Error("Pi-Config is no longer safe to fast-forward. Resolve local changes or Git operations, then run /update-repo again.");
			}
			// Fetch + a pinned fast-forward is a pull without a second network fetch changing the approved target.
			await git(["-c", "submodule.recurse=false", "merge", "--ff-only", "--no-edit", "--no-autostash", actual.targetHead], signal);
		},
	};
}
