import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createLineReader, terminateChildProcess } from "../../_shared/child-process.ts";
import { usageBar } from "./bar.ts";
import { resetsInText } from "./countdown.ts";
import { record } from "./probe.ts";
import { getLimitsDuration } from "./quota.ts";
import type { QuotaSnapshot, QuotaWindow } from "./types.ts";

type CodexCliQuota = Pick<QuotaSnapshot, "session" | "weekly">;
export type LinkedQuotaResult = { state: "ok"; quota: CodexCliQuota } | { state: "unlinked" | "unavailable" };

const FILE_CREDENTIAL_STORE = 'cli_auth_credentials_store="file"';
const QUOTA_HOME_PREFIX = ".codex/pi-usage-accounts";

export function codexQuotaHome(linkKey: string): string {
	if (!/^[a-f0-9]{64}$/u.test(linkKey)) throw new Error("Invalid Codex quota link key.");
	return join(homedir(), QUOTA_HOME_PREFIX, linkKey);
}

function quoteShell(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function createCodexQuotaLauncher(linkKey: string): Promise<string> {
	const home = quoteShell(codexQuotaHome(linkKey));
	const root = join(homedir(), QUOTA_HOME_PREFIX);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const launcherDir = await mkdtemp(join(root, "setup-"));
	await writeFile(join(launcherDir, "link"), [
		"set -eu",
		'action=${1:-login}',
		'case "$action" in login|logout) ;; *) exit 2 ;; esac',
		"umask 077",
		`export CODEX_HOME=${home}`,
		'mkdir -p "$CODEX_HOME"',
		'cd "$CODEX_HOME"',
		"unset CODEX_API_KEY CODEX_ACCESS_TOKEN OPENAI_API_KEY",
		`exec codex "$action" -c '${FILE_CREDENTIAL_STORE}'`,
		"",
	].join("\n"), { flag: "wx", mode: 0o600 });
	return `bash ~/${QUOTA_HOME_PREFIX}/${basename(launcherDir)}/link`;
}

export function normalizeCodexCliQuota(payload: unknown): CodexCliQuota | undefined {
	const result = record(payload);
	const limits = record(record(result?.rateLimitsByLimitId)?.codex) ?? record(result?.rateLimits);
	if (!limits || (limits.limitId != null && limits.limitId !== "codex")) return;

	const quota: CodexCliQuota = {};
	for (const raw of [limits.primary, limits.secondary]) {
		const window = record(raw);
		const { usedPercent, windowDurationMins, resetsAt } = window ?? {};
		if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) continue;
		if (typeof windowDurationMins !== "number") continue;
		const duration = getLimitsDuration(windowDurationMins);
		if (duration !== "5h" && duration !== "weekly") continue;
		const reset = typeof resetsAt === "number" && resetsAt > 0 ? new Date(resetsAt * 1000) : undefined;
		quota[duration === "5h" ? "session" : "weekly"] ??= {
			usedPercent,
			resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined,
		};
	}
	if (quota.session || quota.weekly) return quota;
}

export function formatCodexCliQuota(quota: CodexCliQuota, now: Date): string {
	const row = (label: string, window: QuotaWindow): string => {
		const remaining = Math.max(0, 100 - window.usedPercent);
		const reset = window.resetsAt ? new Date(window.resetsAt) : undefined;
		return `${label}: ${usageBar(remaining)} ${Math.round(remaining)}% remaining${reset && reset > now ? ` · ${resetsInText(reset, now)}` : ""}`;
	};
	return [
		"Source: Codex login linked to this slot",
		...(quota.session ? [row("5-hour session limit", quota.session)] : []),
		...(quota.weekly ? [row("Weekly limit", quota.weekly)] : []),
	].join("\n");
}

// Inspect only file metadata. Codex owns and reads each isolated credential.
export async function readCodexCliQuota(linkKey: string, signal?: AbortSignal): Promise<LinkedQuotaResult> {
	const home = codexQuotaHome(linkKey);
	try {
		const dir = await lstat(home);
		const auth = await lstat(join(home, "auth.json"));
		if (!dir.isDirectory() || !auth.isFile()) return { state: "unavailable" };
		if (process.platform !== "win32" && ((dir.mode | auth.mode) & 0o077) !== 0) return { state: "unavailable" };
	} catch (error) {
		return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "unlinked" : "unavailable" };
	}
	if (signal?.aborted) return { state: "unavailable" };
	const quota = await requestCodexQuota(home, signal);
	return quota ? { state: "ok", quota } : { state: "unavailable" };
}

function requestCodexQuota(home: string, signal?: AbortSignal): Promise<CodexCliQuota | undefined> {
	return new Promise((resolve) => {
		const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
		delete env.CODEX_API_KEY;
		delete env.CODEX_ACCESS_TOKEN;
		delete env.OPENAI_API_KEY;
		const child = spawn("codex", [
			"app-server", "--listen", "stdio://", "--forced-login-method", "chatgpt",
			"-c", FILE_CREDENTIAL_STORE, "-c", "analytics.enabled=false", "-c", 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
		], { cwd: home, env, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
		let settled = false;
		let initialized = false;
		const finish = (quota?: CodexCliQuota) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", stop);
			if (child.pid) void terminateChildProcess(child, { graceMs: 200, group: true });
			resolve(quota);
		};
		const stop = () => finish();
		const timeout = setTimeout(stop, 5_000);
		const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
		const reader = createLineReader((line) => {
			if (settled) return;
			let message: Record<string, unknown> | undefined;
			try { message = record(JSON.parse(line)); } catch { return; }
			if (message?.id === 1 && !initialized) {
				if (!record(message.result)) return stop();
				initialized = true;
				send({ method: "initialized", params: {} });
				send({ id: 2, method: "account/rateLimits/read" });
			} else if (message?.id === 2 && initialized) {
				finish(normalizeCodexCliQuota(message.result));
			}
		}, { maxLineBytes: 256 * 1024 });
		child.on("error", stop);
		child.stdin.on("error", stop);
		child.stdout.on("data", (chunk: Buffer) => reader.push(chunk));
		child.once("close", () => { reader.end(); stop(); });
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) return stop();
		send({ id: 1, method: "initialize", params: { clientInfo: { name: "pi_provider_usage", version: "0.1.0" } } });
	});
}
