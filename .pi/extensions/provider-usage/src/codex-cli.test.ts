import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { codexQuotaHome, createCodexQuotaLauncher, formatCodexCliQuota, normalizeCodexCliQuota, readCodexCliQuota } from "./codex-cli.ts";

const window = (usedPercent: number, windowDurationMins: number, resetsAt?: number) => ({ usedPercent, windowDurationMins, resetsAt });

describe("Codex app-server quota", () => {
	it("prefers the codex bucket and recognizes five-hour and weekly windows by duration", () => {
		const now = new Date("2026-12-26T12:00:00Z");
		const reset = Date.parse("2026-12-26T13:00:00Z") / 1000;
		const quota = normalizeCodexCliQuota({
			rateLimits: { primary: window(99, 300) },
			rateLimitsByLimitId: {
				codex_other: { primary: window(98, 300) },
				codex: { primary: window(20, 10_080), secondary: window(35, 300, reset) },
			},
		});
		expect(quota).toEqual({ session: { usedPercent: 35, resetsAt: "2026-12-26T13:00:00.000Z" }, weekly: { usedPercent: 20 } });
		const text = formatCodexCliQuota(quota!, now);
		expect(text).toContain(`5-hour session limit: [${"█".repeat(13)}${"░".repeat(7)}] 65% remaining · resets in 1h on ${new Date(reset * 1000).getDate()} Dec`);
		expect(text).toMatch(/Weekly limit: \[█{16}░{4}\] 80% remaining/);
	});

	it("shows only a weekly limit when there is no five-hour window, and caps overages at zero remaining", () => {
		const quota = normalizeCodexCliQuota({ rateLimits: { primary: window(110, 10_080, 1), secondary: window(50, 1440) } });
		const text = formatCodexCliQuota(quota!, new Date("2026-12-26T12:00:00Z"));
		expect(text).toMatch(/Weekly limit: \[░{20}\] 0% remaining/);
		expect(text).not.toMatch(/5-hour|resets in/);
	});

	it("shows a full bar when none of the allowance has been used", () => {
		const text = formatCodexCliQuota({ session: { usedPercent: 0 } }, new Date());
		expect(text).toMatch(/5-hour session limit: \[█{20}\] 100% remaining/);
	});

	it.each([
		undefined,
		{ rateLimits: {} },
		{ rateLimits: { limitId: "codex_other", primary: window(20, 300) } },
		{ rateLimits: { primary: window(Number.NaN, 300), secondary: window(40, 1440) } },
		{ rateLimits: { primary: window(-1, 300) } },
	])("ignores unusable data or unrelated buckets", (payload) => {
		expect(normalizeCodexCliQuota(payload)).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")("runs the short copy/paste launcher with separate homes, including a home path with quotes and spaces", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-codex-launch-test-"));
		try {
			const home = join(root, "Test User's Home");
			await mkdir(home);
			vi.stubEnv("HOME", home);
			vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
			vi.stubEnv("CODEX_HOME", join(root, "global-home"));
			vi.stubEnv("CODEX_ACCESS_TOKEN", "not-a-real-token");
			await writeFile(join(root, "codex"), `#!/bin/sh\n[ -z "\${CODEX_ACCESS_TOKEN:-}" ] || exit 1\nprintf '%s\\n' "$CODEX_HOME" "$@"\n`, { mode: 0o700 });
			const keys = ["a".repeat(64), "b".repeat(64)];
			const commands = await Promise.all(keys.map(createCodexQuotaLauncher));
			const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
			for (const [index, command] of commands.entries()) {
				const expected = codexQuotaHome(keys[index]!);
				await expect(lstat(expected)).rejects.toMatchObject({ code: "ENOENT" });
				expect(command.length).toBeLessThan(60);
				const output = execFileSync(shell, ["-c", command], { encoding: "utf8" });
				expect(output.trimEnd().split("\n")).toEqual([expected, "login", "-c", 'cli_auth_credentials_store="file"']);
				expect((await lstat(expected)).mode & 0o777).toBe(0o700);
			}
			const output = execFileSync(shell, ["-c", `${commands[0]} logout`], { encoding: "utf8" });
			expect(output.trimEnd().split("\n")[1]).toBe("logout");
		} finally {
			vi.unstubAllEnvs();
			await rm(root, { force: true, recursive: true });
		}
	});

	it.skipIf(process.platform === "win32")("passes an isolated CODEX_HOME for each slot and never probes an unlinked slot", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-codex-link-test-"));
		try {
			vi.stubEnv("HOME", root);
			vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
			vi.stubEnv("CODEX_HOME", join(root, "global-home"));
			vi.stubEnv("CODEX_ACCESS_TOKEN", "not-a-real-token");
			const firstKey = "a".repeat(64);
			const secondKey = "b".repeat(64);
			const first = codexQuotaHome(firstKey);
			const second = codexQuotaHome(secondKey);
			for (const home of [first, second]) {
				await mkdir(home, { recursive: true, mode: 0o700 });
				await writeFile(join(home, "auth.json"), "{}", { mode: 0o600 });
			}
			await writeFile(join(root, "codex"), `#!/usr/bin/env node
const { realpathSync } = require("node:fs");
const readline = require("node:readline");
const home = process.env.CODEX_HOME;
const args = process.argv.slice(2);
if (realpathSync(home) !== realpathSync(process.cwd()) || process.env.CODEX_ACCESS_TOKEN || !args.includes('cli_auth_credentials_store="file"') || !args.includes("--forced-login-method")) process.exit(1);
const usedPercent = home === ${JSON.stringify(first)} ? 80 : home === ${JSON.stringify(second)} ? 40 : undefined;
if (usedPercent === undefined) process.exit(1);
let initialized = false;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") console.log(JSON.stringify({id: request.id, result: {}}));
  else if (request.method === "initialized") initialized = true;
  else if (request.method === "account/rateLimits/read" && initialized) {
    console.log(JSON.stringify({id: request.id, result: {rateLimits: {primary: {usedPercent, windowDurationMins:300}}}}));
  } else process.exit(1);
});
`, { mode: 0o700 });
			const results = await Promise.all([readCodexCliQuota(firstKey), readCodexCliQuota(secondKey), readCodexCliQuota("c".repeat(64))]);
			expect(results).toMatchObject([
				{ state: "ok", quota: { session: { usedPercent: 80 } } },
				{ state: "ok", quota: { session: { usedPercent: 40 } } },
				{ state: "unlinked" },
			]);
		} finally {
			vi.unstubAllEnvs();
			await rm(root, { force: true, recursive: true });
		}
	});
});
