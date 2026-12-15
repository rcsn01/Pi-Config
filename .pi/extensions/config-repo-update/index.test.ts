import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createRepoUpdateExtension } from "./index.ts";
import type { RepoCheck, RepoSnapshot } from "./git.ts";

const snapshot: RepoSnapshot = {
	branch: "main", head: "a".repeat(40), target: "refs/remotes/origin/main", targetHead: "b".repeat(40),
	origin: "https://secret@example.invalid/repo.git", ahead: 0, behind: 1, clean: true, operation: false,
};

function harness(changes: Partial<RepoSnapshot> = {}) {
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, any>();
	const check = vi.fn(async (_signal: AbortSignal): Promise<RepoCheck> => ({ kind: "checked", snapshot: { ...snapshot, ...changes } }));
	const pull = vi.fn(async (_snapshot: RepoSnapshot, _signal: AbortSignal) => {});
	const pi = {
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		sendMessage: vi.fn(),
	} as unknown as ExtensionAPI;
	createRepoUpdateExtension("/config-repo", { check, pull })(pi);
	const ctx = {
		cwd: "/unrelated-project", hasUI: true, mode: "tui",
		ui: { notify: vi.fn(), confirm: vi.fn(async () => true) },
	} as any;
	return {
		pi, ctx, check, pull,
		start: (reason = "startup") => handlers.get("session_start")!({ reason }, ctx),
		shutdown: () => handlers.get("session_shutdown")!({}, ctx),
		run: () => commands.get("update-repo").handler("", ctx),
	};
}

describe("Pi-Config update extension", () => {
	it("checks on startup without blocking and asks before updating", async () => {
		const h = harness();
		expect(h.start()).toBeUndefined();
		await vi.waitFor(() => expect(h.pull).toHaveBeenCalledTimes(1));
		expect(h.ctx.ui.confirm).toHaveBeenCalledWith("Update Pi-Config?",
			expect.stringContaining("/config-repo"), expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(h.ctx.ui.confirm.mock.calls[0][1]).toContain("origin/main");
		expect(h.ctx.ui.confirm.mock.calls[0][1]).not.toContain("secret");
		expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("/reload"), "info");
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("never pulls after declining the dialog", async () => {
		const h = harness();
		h.ctx.ui.confirm.mockResolvedValue(false);
		await h.run();
		expect(h.pull).not.toHaveBeenCalled();
	});

	it.each([
		[{ ahead: 0, behind: 0 }, "up to date"],
		[{ ahead: 2, behind: 0 }, "Nothing to pull"],
		[{ ahead: 1, behind: 2 }, "diverged"],
		[{ clean: false }, "local changes"],
		[{ operation: true }, "unfinished Git operation"],
	] as const)("does not offer an unsafe or unnecessary pull: %j", async (changes, message) => {
		const h = harness(changes);
		await h.run();
		expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
		expect(h.pull).not.toHaveBeenCalled();
		expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(message), expect.any(String));
	});

	it("keeps up-to-date startup checks quiet and checks only once", async () => {
		const h = harness({ behind: 0 });
		h.start();
		await vi.waitFor(() => expect(h.check).toHaveBeenCalledTimes(1));
		h.start();
		h.start("reload");
		h.start("new");
		expect(h.check).toHaveBeenCalledTimes(1);
		expect(h.ctx.ui.notify).not.toHaveBeenCalled();
		await h.run(); // Join the still-finishing startup check.
		await h.run(); // A later manual request performs a fresh fetch.
		expect(h.check).toHaveBeenCalledTimes(2);
	});

	it.each(["print", "json"])("does not fetch or prompt in %s mode", async (mode) => {
		const h = harness();
		h.ctx.mode = mode;
		h.ctx.hasUI = false;
		h.start();
		await h.run();
		expect(h.check).not.toHaveBeenCalled();
	});

	it("supports an RPC UI", async () => {
		const h = harness();
		h.ctx.mode = "rpc";
		await h.run();
		expect(h.pull).toHaveBeenCalledTimes(1);
	});

	it("prevents overlapping checks and dialogs", async () => {
		const h = harness();
		let release!: (value: RepoCheck) => void;
		h.check.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		h.start();
		const command = h.run();
		expect(h.check).toHaveBeenCalledTimes(1);
		release({ kind: "checked", snapshot });
		await command;
		expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(1);
	});

	it("aborts a startup check when the session shuts down", async () => {
		const h = harness();
		h.check.mockImplementationOnce((signal) => new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		}));
		h.start();
		await h.shutdown();
		expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
		expect(h.ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("does not pull if shutdown happens during confirmation", async () => {
		const h = harness();
		let release!: (value: boolean) => void;
		h.ctx.ui.confirm.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		h.start();
		await vi.waitFor(() => expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(1));
		const shutdown = h.shutdown();
		release(true);
		await shutdown;
		expect(h.pull).not.toHaveBeenCalled();
	});

	it("reports check and apply failures without invoking the agent", async () => {
		const h = harness();
		h.check.mockRejectedValueOnce(new Error("offline"));
		await h.run();
		expect(h.ctx.ui.notify).toHaveBeenCalledWith("Pi-Config update failed: offline", "error");
		h.pull.mockRejectedValueOnce(new Error("changed during confirmation"));
		await h.run();
		expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("changed during confirmation"), "error");
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
	});
});
