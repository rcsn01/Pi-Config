import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGit } from "../_shared/git.ts";
import { createRepoUpdateExtension } from "./index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRepoUpdater, type RepoSnapshot } from "./git.ts";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const signal = () => new AbortController().signal;
const commit = (cwd: string, message: string) => runGit(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", message]);

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "pi-repo-update-"));
	directories.push(dir);
	const origin = join(dir, "origin.git");
	const seed = join(dir, "seed");
	const local = join(dir, "local");
	await runGit(dir, ["init", "--bare", "--initial-branch=main", origin]);
	await runGit(dir, ["clone", origin, seed]);
	await writeFile(join(seed, "config.txt"), "initial\n");
	await runGit(seed, ["add", "config.txt"]);
	await commit(seed, "initial");
	await runGit(seed, ["push", "origin", "main"]);
	await runGit(dir, ["clone", origin, local]);
	const updater = createRepoUpdater(local);
	const advance = async () => {
		await writeFile(join(seed, "config.txt"), "updated\n");
		await runGit(seed, ["add", "config.txt"]);
		await commit(seed, "update");
		await runGit(seed, ["push", "origin", "main"]);
	};
	const check = async (): Promise<RepoSnapshot> => {
		const result = await updater.check(signal());
		if (result.kind !== "checked") throw new Error(result.reason);
		return result.snapshot;
	};
	return { dir, origin, seed, local, updater, advance, check };
}

describe("Pi-Config origin updater with real local repositories", () => {
	it("fetches origin, detects a behind checkout, and fast-forwards only after apply", async () => {
		const f = await fixture();
		expect(await f.check()).toMatchObject({ ahead: 0, behind: 0, clean: true });
		await f.advance();
		const snapshot = await f.check();
		expect(snapshot).toMatchObject({ branch: "main", target: "refs/remotes/origin/main", ahead: 0, behind: 1 });
		expect(await readFile(join(f.local, "config.txt"), "utf8")).toBe("initial\n");
		await f.updater.pull(snapshot, signal());
		expect(await readFile(join(f.local, "config.txt"), "utf8")).toBe("updated\n");
		expect(await f.check()).toMatchObject({ ahead: 0, behind: 0 });
	});

	it("offers and applies an update through the command while the session is in another project", async () => {
		const f = await fixture();
		await f.advance();
		let command: any;
		createRepoUpdateExtension(f.local, f.updater)({
			on: () => {},
			registerCommand: (_name: string, registration: any) => { command = registration; },
		} as unknown as ExtensionAPI);
		let confirmed = false;
		const notices: string[] = [];
		await command.handler("", {
			cwd: f.seed, mode: "tui", hasUI: true,
			ui: {
				confirm: async (_title: string, message: string) => {
					expect(message).toContain(f.local);
					expect(message).toContain("origin/main");
					expect(await readFile(join(f.local, "config.txt"), "utf8")).toBe("initial\n");
					confirmed = true;
					return true;
				},
				notify: (message: string) => { notices.push(message); },
			},
		});
		expect(confirmed).toBe(true);
		expect(await readFile(join(f.local, "config.txt"), "utf8")).toBe("updated\n");
		expect(notices.at(-1)).toContain("/reload");
	});

	it("detects ahead and diverged branches without rewriting local commits", async () => {
		const f = await fixture();
		await writeFile(join(f.local, "local.txt"), "local\n");
		await runGit(f.local, ["add", "local.txt"]);
		await commit(f.local, "local");
		expect(await f.check()).toMatchObject({ ahead: 1, behind: 0 });
		await f.advance();
		const snapshot = await f.check();
		expect(snapshot).toMatchObject({ ahead: 1, behind: 1 });
		await expect(f.updater.pull(snapshot, signal())).rejects.toThrow("no longer safe");
		expect((await runGit(f.local, ["rev-parse", "HEAD"])).stdout.trim()).toBe(snapshot.head);
	});

	it.each(["tracked", "staged", "untracked"])("refuses %s edits made during confirmation", async (kind) => {
		const f = await fixture();
		await f.advance();
		const snapshot = await f.check();
		await writeFile(join(f.local, kind === "untracked" ? "notes.txt" : "config.txt"), "user edit\n");
		if (kind === "staged") await runGit(f.local, ["add", "config.txt"]);
		await expect(f.updater.pull(snapshot, signal())).rejects.toThrow("no longer safe");
		expect((await runGit(f.local, ["rev-parse", "HEAD"])).stdout.trim()).toBe(snapshot.head);
		expect(await readFile(join(f.local, kind === "untracked" ? "notes.txt" : "config.txt"), "utf8")).toBe("user edit\n");
	});

	it("rejects a branch switch during confirmation", async () => {
		const f = await fixture();
		await f.advance();
		const snapshot = await f.check();
		await runGit(f.local, ["switch", "-c", "other"]);
		await expect(f.updater.pull(snapshot, signal())).rejects.toThrow("changed during confirmation");
	});

	it("rejects a changed origin URL during confirmation", async () => {
		const f = await fixture();
		await f.advance();
		const snapshot = await f.check();
		await runGit(f.local, ["remote", "set-url", "origin", f.seed]);
		await expect(f.updater.pull(snapshot, signal())).rejects.toThrow("changed during confirmation");
	});

	it("rejects a fetched target changing during confirmation", async () => {
		const f = await fixture();
		await f.advance();
		const snapshot = await f.check();
		await writeFile(join(f.seed, "extra.txt"), "extra");
		await runGit(f.seed, ["add", "extra.txt"]);
		await commit(f.seed, "extra");
		await runGit(f.seed, ["push", "origin", "main"]);
		await runGit(f.local, ["fetch", "origin"]);
		await expect(f.updater.pull(snapshot, signal())).rejects.toThrow("changed during confirmation");
	});

	it("detects an unfinished Git operation even with a clean worktree", async () => {
		const f = await fixture();
		await f.advance();
		const snapshot = await f.check();
		await writeFile(join(f.local, ".git", "CHERRY_PICK_HEAD"), `${snapshot.head}\n`);
		expect(await f.check()).toMatchObject({ operation: true });
		await expect(f.updater.pull(snapshot, signal())).rejects.toThrow("no longer safe");
	});

	it("uses an origin upstream even when the local branch name differs", async () => {
		const f = await fixture();
		await runGit(f.local, ["switch", "-c", "my-config", "--track", "origin/main"]);
		await f.advance();
		expect(await f.check()).toMatchObject({ branch: "my-config", target: "refs/remotes/origin/main", behind: 1 });
	});

	it("falls back to the matching origin branch without tracking configuration", async () => {
		const f = await fixture();
		await runGit(f.local, ["branch", "--unset-upstream"]);
		await f.advance();
		expect(await f.check()).toMatchObject({ target: "refs/remotes/origin/main", behind: 1 });
	});

	it("does not use stale refs for a deleted remote branch", async () => {
		const f = await fixture();
		await runGit(f.seed, ["push", "origin", "HEAD:refs/heads/temporary"]);
		await runGit(f.local, ["fetch", "origin"]);
		await runGit(f.local, ["switch", "--track", "origin/temporary"]);
		await runGit(f.seed, ["push", "origin", ":refs/heads/temporary"]);
		expect(await f.updater.check(signal())).toMatchObject({ kind: "skipped", reason: expect.stringContaining("No matching origin branch") });
	});

	it("skips missing origin, detached HEAD, and missing corresponding branches", async () => {
		const f = await fixture();
		await runGit(f.local, ["switch", "-c", "local-only"]);
		expect(await f.updater.check(signal())).toMatchObject({ kind: "skipped", reason: expect.stringContaining("No matching origin branch") });
		await runGit(f.local, ["checkout", "--detach"]);
		expect(await f.updater.check(signal())).toMatchObject({ kind: "skipped", reason: expect.stringContaining("detached") });
		await runGit(f.local, ["switch", "main"]);
		await runGit(f.local, ["remote", "remove", "origin"]);
		expect(await f.updater.check(signal())).toMatchObject({ kind: "skipped", reason: expect.stringContaining("no origin") });
	});

	it("skips a branch tracking a different remote rather than pulling origin into it", async () => {
		const f = await fixture();
		await runGit(f.local, ["remote", "add", "other", f.origin]);
		await runGit(f.local, ["fetch", "other"]);
		await runGit(f.local, ["branch", "--set-upstream-to=other/main"]);
		expect(await f.updater.check(signal())).toMatchObject({ kind: "skipped", reason: expect.stringContaining("other than origin") });
	});

	it("honors cancellation without attempting a pull", async () => {
		const f = await fixture();
		const controller = new AbortController();
		controller.abort();
		await expect(f.updater.check(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
	});

	it("refuses an extension path inside an unrelated parent repository", async () => {
		const f = await fixture();
		expect(await createRepoUpdater(join(f.local, ".git")).check(signal())).toMatchObject({ kind: "skipped" });
	});

	it("surfaces fetch failure without exposing remote credentials", async () => {
		const f = await fixture();
		await runGit(f.local, ["remote", "set-url", "origin", join(f.dir, "missing-secret")]);
		await expect(f.updater.check(signal())).rejects.toThrow("Git fetch failed");
		await expect(f.updater.check(signal())).rejects.not.toThrow("missing-secret");
	});
});
