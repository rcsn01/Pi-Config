/**
 * Protected paths: files whose change can run code later, hold credentials,
 * or change how the agent itself is governed. In auto-review mode a write to
 * one always goes to the Guardian, even inside the workspace.
 *
 * Pure apart from symlink resolution: a path is protected when either its
 * lexical location or the real file it reaches is protected.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveToolPath } from "../_shared/command-policy.ts";

/** The permission system's own code: this extension and the shared policy modules it trusts. */
const PERMISSION_SOURCES = [
	fileURLToPath(new URL(".", import.meta.url)),
	fileURLToPath(new URL("../_shared/command-policy.ts", import.meta.url)),
	fileURLToPath(new URL("../_shared/security.ts", import.meta.url)),
	fileURLToPath(new URL("../_shared/pi-config.ts", import.meta.url)),
].map((source) => realPathOrSelf(source.replace(/\/$/, "")));

const SHELL_STARTUP_FILES = new Set([
	".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile",
	".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout",
]);
const CODE_RUNNING_CONFIG_FILES = new Set([".gitconfig", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc", ".netrc", ".mcp.json"]);
const PROJECT_PI_CONFIG_FILES = new Set(["settings.json", "pi-config.json", "mcp.json", "SYSTEM.md", "APPEND_SYSTEM.md"]);

function realPathOrSelf(target: string): string {
	try {
		return fs.realpathSync(target);
	} catch {
		// A new file: resolve its parent so a symlinked directory is still followed.
		try {
			return path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
		} catch {
			return target;
		}
	}
}

function within(target: string, root: string): boolean {
	return target === root || target.startsWith(root + path.sep);
}

function reasonFor(absolute: string, home: string): string | undefined {
	const segments = absolute.split(path.sep);
	const name = segments.at(-1) ?? "";
	const parent = segments.at(-2) ?? "";
	if (PERMISSION_SOURCES.some((source) => within(absolute, source))) return "the permission system's own code";
	if (within(absolute, path.join(home, ".pi"))) return "pi agent configuration";
	if (parent === ".pi" && PROJECT_PI_CONFIG_FILES.has(name)) return "project pi configuration";
	if (segments.includes(".git")) return "git internals (hooks and config run code)";
	if (segments.includes(".husky") || segments.includes(".githooks")) return "git hooks";
	if (segments.includes(".ssh") || segments.includes(".gnupg") || segments.includes(".aws")) return "credentials";
	if (SHELL_STARTUP_FILES.has(name) || absolute.includes(`${path.sep}.config${path.sep}fish${path.sep}`)) return "shell startup file";
	if (CODE_RUNNING_CONFIG_FILES.has(name)) return "tool configuration that can run code or hold credentials";
	if (segments.includes(".vscode")) return "editor configuration that can run tasks";
	return undefined;
}

/** Why writing `inputPath` (resolved against `cwd`) needs review, or undefined when it is not protected. */
export function protectedPathReason(inputPath: string, cwd: string, home = os.homedir()): string | undefined {
	if (!inputPath) return undefined;
	const lexical = resolveToolPath(inputPath, cwd);
	return reasonFor(lexical, home) ?? reasonFor(realPathOrSelf(lexical), realPathOrSelf(home));
}

// ── Shell commands ─────────────────────────────────────────────────────

/** Commands whose every path argument may be changed or removed. */
const MUTATING_COMMANDS = new Set(["mv", "rm", "rmdir", "unlink", "touch", "truncate", "chmod", "chown", "chgrp", "mkdir", "ln"]);
/** Commands that write only their last path argument. */
const COPYING_COMMANDS = new Set(["cp", "install", "rsync"]);
/** Prefixes that run the next word as the command. */
const COMMAND_PREFIXES = new Set(["sudo", "env", "command", "builtin", "exec", "nohup", "time", "xargs"]);

function unquote(word: string): string {
	return word.replace(/^["']|["']$/g, "");
}

function isPathWord(word: string): boolean {
	return word.length > 0 && !word.startsWith("-") && !word.includes("=") && !/[$`*?]/.test(word);
}

/** Paths a single simple command writes, by its shape. */
function writeTargets(words: string[]): string[] {
	const targets: string[] = [];
	const rest: string[] = [];
	for (let index = 0; index < words.length; index++) {
		const word = words[index]!;
		// Output redirection: `> file`, `>> file`, `>file`, `2> file`. Not `>&2` or `/dev/null`.
		const redirect = /^\d*>>?(.*)$/.exec(word);
		if (redirect) {
			const target = redirect[1] || words[++index] || "";
			if (!target.startsWith("&") && target !== "/dev/null") targets.push(unquote(target));
			continue;
		}
		rest.push(word);
	}
	let start = 0;
	while (start < rest.length && (COMMAND_PREFIXES.has(rest[start]!) || /^\w+=/.test(rest[start]!))) start++;
	const command = path.basename(rest[start] ?? "");
	const args = rest.slice(start + 1).map(unquote).filter(isPathWord);
	if (command === "tee" || MUTATING_COMMANDS.has(command)) targets.push(...args);
	else if (COPYING_COMMANDS.has(command) && args.length > 0) targets.push(args.at(-1)!);
	else if (command === "dd") {
		for (const word of rest) if (word.startsWith("of=")) targets.push(unquote(word.slice(3)));
	} else if ((command === "sed" || command === "perl") && rest.some((word) => /^-[a-zA-Z]*i/.test(word))) {
		targets.push(...args);
	}
	return targets;
}

export interface ProtectedTarget {
	path: string;
	reason: string;
}

/**
 * Protected paths a shell command writes: redirection targets and the path
 * arguments of commands that change files. A path that is only read is not
 * reported. Shell variables and globs cannot be resolved and are skipped.
 */
export function protectedCommandTargets(command: string, cwd: string, home = os.homedir()): ProtectedTarget[] {
	const found: ProtectedTarget[] = [];
	const seen = new Set<string>();
	const normalized = command.replace(/\\\n/g, " ");
	for (const segment of normalized.split(/&&|\|\||[;|\n&()]/)) {
		const words = segment.trim().split(/\s+/).filter(Boolean);
		for (const target of writeTargets(words)) {
			if (seen.has(target)) continue;
			seen.add(target);
			const reason = protectedPathReason(target, cwd, home);
			if (reason) found.push({ path: target, reason });
		}
	}
	return found;
}
