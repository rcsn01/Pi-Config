import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { dangerousCommandReason } from "./security.ts";
import { mutateProjectNamespace, readProjectDocument } from "./pi-config.ts";
import { isRecord } from "./settings-document.ts";

export type ExecPolicyAction = "allow" | "prompt" | "block";

export interface ExecPolicyRule {
	id: string;
	pattern: string;
	action: ExecPolicyAction;
	reason: string;
}

export interface ExecPolicyConfig {
	rules: ExecPolicyRule[];
	defaultAction: ExecPolicyAction;
}

function rulesFile(): string {
	// Test seam: redirect the global rules file (real HOME otherwise).
	return process.env.PI_EXECPOLICY_FILE ?? path.join(os.homedir(), ".pi", "execpolicy.json");
}

const READ_ONLY_COMMAND_RE = /^(ls|cat|head|tail|find|grep|rg|git\s+(log|status|diff|show|branch|tag|stash\s+list)|wc|sort|uniq|file|which|type|echo|pwd|whoami|date|env|printenv|du|df|ps|top|htop|tree|stat|pnpm|npm|npx|node|python|python3|pip|pip3|make|cargo|go|rustc|cc|gcc|clang)\b/;

const EXTERNAL_WRITE_PATH_PATTERNS = [
	/^\/etc\//,
	/^\/usr\//,
	/^\/bin\//,
	/^\/sbin\//,
	/^\/opt\//,
	/^\/var\//,
	/^\/tmp\//,
	/^\/System\//,
	/^\/Library\//,
	/^~\/\.ssh\//,
	/^~\/\.gnupg\//,
	/^~\/\.aws\//,
];

const NETWORK_TOOL_NAMES = new Set([
	"ddg_search",
	"ddg_fetch",
	"web_search",
	"web_fetch",
]);

const NETWORK_COMMAND_PATTERNS = [
	/\bcurl\b/,
	/\bwget\b/,
	/\bssh\b/,
	/\bscp\b/,
	/\brsync\b/,
	/\bnc\b/,
	/\bnetcat\b/,
	/\btelnet\b/,
	/\bfetch\b/,
	/\bgit\s+(fetch|pull|push|clone|remote|ls-remote)\b/,
	/\bnpm\s+(install|uninstall|remove|publish|login|logout|whoami|access|deprecate|audit)\b/,
	/\bpnpm\s+(install|uninstall|remove|publish|login|logout|add|update|audit)\b/,
	/\byarn\s+(install|add|publish|login|logout|upgrade)\b/,
	/\bpip\s+(install|download)\b/,
	/\bpip3\s+(install|download)\b/,
	/\bcargo\s+(install|build|publish)\b/,
	/\bgo\s+(get|install|download)\b/,
	/\bdocker\s+(pull|push|run|login)\b/,
	/\bbrew\s+(install|update|upgrade)\b/,
	/\bapt\b/,
	/\byum\b/,
	/\bzypper\b/,
	/\bdnf\b/,
	/\bgh\s+(pr|issue|repo|release)\b/,
	/\bgcloud\b/,
	/\baws\b/,
	/\baz\b/,
	/\bdig\b/,
	/\bnslookup\b/,
	/\bhost\b/,
	/\bping\b/,
	/\btraceroute\b/,
	// The desktop opener, not a call such as Python's `open(path)` or a method such as `fs.open`.
	/(?<![\w.-])open(?=\s+[^\s=(])/,
	/\bxdg-open\b/,
	// Calls connected services (Slack, Outlook, Jira) from the shell.
	/\bmcpx\b/,
	// Scripts that use the network from inside an interpreter.
	/\b(?:import|from)\s+(?:requests|httpx|aiohttp|urllib3?|http\.client|socket|smtplib|ftplib|websockets?|slack_sdk|boto3)\b/,
	/\b(?:requests|httpx)\.(?:get|post|put|patch|delete|head|request)\s*\(/,
	/\burllib\.request\b/,
	/["'](?:node:)?(?:https?|net|tls|dgram|undici|axios)["']/,
	/["']https?:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])/,
];

const GITHUB_SNAPSHOT_HELPER_PATH = ".pi/skills/github-repo-explorer/scripts/github-repo-snapshot.mjs";
const GITHUB_SNAPSHOT_HELPER_ABSOLUTE_PATH = fileURLToPath(new URL("../../skills/github-repo-explorer/scripts/github-repo-snapshot.mjs", import.meta.url));
const GITHUB_SNAPSHOT_HELPER_BASENAME = "github-repo-snapshot.mjs";
const SNAPSHOT_COMMAND_UNSAFE_CHARS = new Set([
	";", "&", "|", "`", "$", "(", ")", "<", ">", "!", "'", "\"", "#",
	"*", "?", "[", "]", "{", "}", "\\", "~", "\r", "\n",
]);

const SENSITIVE_PATH_PATTERNS = [
	/(^|\/)\.env(?:\.|$)/,
	/(^|\/)\.ssh(?:\/|$)/,
	/(^|\/)\.gnupg(?:\/|$)/,
	/(^|\/)\.aws(?:\/|$)/,
	/(^|\/)\.config\/gh(?:\/|$)/,
	/(^|\/)\.npmrc$/,
	/(^|\/)\.pypirc$/,
	/(^|\/)credentials$/,
	/(^|\/)credentials\.json$/,
	/(^|\/)token(?:s)?(?:\.json)?$/,
];

// ── Path utilities ─────────────────────────────────────────────────────

/**
 * Resolve a tool input path against cwd. Handles ~, relative, and absolute.
 * Returns the absolute resolved path.
 */
export function resolveToolPath(inputPath: string, cwd: string): string {
	if (inputPath.startsWith("~")) {
		inputPath = inputPath.replace(/^~/, process.env.HOME || os.homedir());
	}
	if (path.isAbsolute(inputPath)) return path.resolve(inputPath);
	return path.resolve(cwd, inputPath);
}

/**
 * Check whether a resolved absolute path is within (or equal to) the workspace root.
 * Resolves symlinks for robust containment testing.
 */
export function isPathWithinCwd(targetPath: string, cwd: string): boolean {
	const resolvedTarget = resolveToolPath(targetPath, cwd);
	const resolvedCwd = path.resolve(cwd);

	// Symlink-aware: resolve real paths before accepting an existing path.
	try {
		const realCwd = fs.realpathSync(resolvedCwd);
		const realTarget = fs.realpathSync(resolvedTarget);
		if (realTarget === realCwd) return true;
		if (realTarget.startsWith(realCwd + path.sep)) return true;
		return false;
	} catch {
		// realpathSync can fail if the target does not exist yet (new file write).
		// Resolve the parent directory so symlinks in the path are still caught.
		try {
			const parent = path.dirname(resolvedTarget);
			const realParent = fs.realpathSync(parent);
			const realCwd = fs.realpathSync(resolvedCwd);
			if (realParent === realCwd) return true;
			if (realParent.startsWith(realCwd + path.sep)) return true;
			return false;
		} catch {
			// If neither target nor parent exists, fall back to lexical containment.
		}
	}

	return resolvedTarget === resolvedCwd || resolvedTarget.startsWith(resolvedCwd + path.sep);
}

/**
 * Check if a path is intended for writing outside the workspace.
 */
export function isExternalWritePath(inputPath: string): boolean {
	const resolved = inputPath.startsWith("~")
		? inputPath.replace(/^~/, process.env.HOME || "/Users")
		: inputPath;
	return EXTERNAL_WRITE_PATH_PATTERNS.some((pattern) => pattern.test(resolved));
}

export function isSensitivePath(inputPath: string): boolean {
	const normalized = inputPath
		.replace(/^~/, process.env.HOME || os.homedir())
		.split(path.sep)
		.join("/");
	return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

// ── External path extraction from bash commands ────────────────────────

/**
 * Scan a shell command string for absolute paths and return those that
 * fall outside the workspace. Used by auto-review mode to flag commands
 * that may write/delete outside cwd (e.g., rm -rf /some/path, npm -g).
 */
export function extractExternalPathsFromCommand(command: string, cwd: string): string[] {
	// Match absolute Unix paths (/foo/bar), home paths (~/foo/bar), Windows paths (C:\foo)
	// Exclude single-char paths like /c from "cmd.exe /c"
	const pathPattern = /(?:^|[\s;|&`$()!])((?:\/[^\s;|&`$()!*?"'<>{}[\]\\#]{2,})|~\/[^\s;|&`$()!*?"'<>{}[\]\\#]+|[A-Z]:\\[^\s;|&`$()!*?"'<>{}[\]\\#]+)/g;
	const normalized = normalizeShellCommand(command);
	// The helper's absolute script path may be outside the workspace; scan its arguments, not the trusted executable path.
	const tokens = normalized.split(/[ \t]+/);
	const trustedHelperPrefix = tokens.length >= 2 && tokens[0] === "node" && isBundledSnapshotHelperPath(tokens[1] ?? "", cwd)
		? `node ${tokens[1]}`
		: undefined;
	const pathScanCommand = trustedHelperPrefix !== undefined
		&& normalized.startsWith(trustedHelperPrefix)
		&& (normalized.length === trustedHelperPrefix.length || /[ \t]/.test(normalized[trustedHelperPrefix.length]))
		? normalized.slice(trustedHelperPrefix.length)
		: command;
	const external: string[] = [];
	const seen = new Set<string>();

	let match: RegExpExecArray | null;
	while ((match = pathPattern.exec(pathScanCommand)) !== null) {
		let rawPath = match[1];
		// Expand ~ to home
		if (rawPath.startsWith("~")) {
			rawPath = rawPath.replace(/^~/, process.env.HOME || os.homedir());
		}
		// Normalize
		const resolved = path.resolve(rawPath);
		if (seen.has(resolved)) continue;
		seen.add(resolved);

		// Check if it's outside the workspace
		if (!isPathWithinCwd(resolved, cwd)) {
			external.push(resolved);
		}
	}
	return external;
}

// ── Network detection ──────────────────────────────────────────────────

export function isNetworkToolName(toolName: string): boolean {
	return NETWORK_TOOL_NAMES.has(toolName);
}

function normalizeShellCommand(command: string): string {
	return command.replace(/\\\n/g, " ").trim();
}

function containsSnapshotCommandSyntax(command: string): boolean {
	for (const character of command) {
		if (SNAPSHOT_COMMAND_UNSAFE_CHARS.has(character)) return true;
	}
	return false;
}

/**
 * True for both canonical helper invocations and commands that mention the
 * helper in a wrapper or compound command. Callers should fail closed when
 * this is true but githubRepositorySnapshotOperation() returns undefined.
 */
export function mentionsGithubRepositorySnapshotHelper(command: string): boolean {
	return normalizeShellCommand(command).includes(GITHUB_SNAPSHOT_HELPER_BASENAME);
}

/**
 * True when `candidate` names the bundled snapshot helper script: the
 * workspace-relative path resolved against cwd, or a clean absolute path —
 * no `.` or `..` segments — that canonicalizes to the bundled script.
 * Canonicalization matters because pi presents global skills through
 * ~/.pi/agent/skills, a symlink into this repository, while Node's ESM
 * loader resolves this extension to its real path, so the same trusted
 * script is legitimately addressed by more than one string. Symlinked
 * aliases stay pinned to the bundled file's identity; traversal spellings
 * and every other path keep failing closed.
 */
function isBundledSnapshotHelperPath(candidate: string, cwd: string): boolean {
	if (candidate === GITHUB_SNAPSHOT_HELPER_PATH) {
		return path.resolve(cwd, candidate) === GITHUB_SNAPSHOT_HELPER_ABSOLUTE_PATH;
	}
	if (!path.isAbsolute(candidate)) return false;
	if (candidate.split("/").some((segment) => segment === "." || segment === "..")) return false;
	if (candidate === GITHUB_SNAPSHOT_HELPER_ABSOLUTE_PATH) return true;
	try {
		return fs.realpathSync(candidate) === fs.realpathSync(GITHUB_SNAPSHOT_HELPER_ABSOLUTE_PATH);
	} catch {
		return false;
	}
}

export function githubRepositorySnapshotOperation(command: string, cwd = process.cwd()): "acquire" | "list" | "remove" | undefined {
	const normalized = normalizeShellCommand(command);
	if (containsSnapshotCommandSyntax(normalized)) return undefined;
	const args = normalized.split(/[ \t]+/);
	if (args[0] !== "node" || !isBundledSnapshotHelperPath(args[1] ?? "", cwd)) return undefined;

	switch (args[2]) {
		case "list":
			return args.length === 3 ? "list" : undefined;
		case "acquire":
			return args.length === 4 || (args.length === 6 && args[4] === "--ref") ? "acquire" : undefined;
		case "remove":
			return args.length === 5 && /^ghr_[0-9a-f]{24}$/.test(args[3]) && args[4] === "--confirm" ? "remove" : undefined;
		default:
			return undefined;
	}
}

/** Whether npx, run in `dir`, finds `tool` in the project instead of downloading it. */
function isInstalledNpxTool(tool: string, dir: string): boolean {
	if (!/^[\w-][\w.-]*$/.test(tool)) return false;
	// npx uses the nearest directory with a package.json or node_modules.
	for (let current = dir; ; current = path.dirname(current)) {
		if (fs.existsSync(path.join(current, "node_modules")) || fs.existsSync(path.join(current, "package.json"))) {
			return fs.existsSync(path.join(current, "node_modules", ".bin", tool));
		}
		if (current === path.dirname(current)) return false;
	}
}

/**
 * True when any `npx` in the command may download a package. Follows plain
 * `cd` steps to find the project npx runs in. A directory it cannot work out,
 * such as one from a variable, counts as a possible download.
 */
function mayDownloadWithNpx(command: string, cwd: string): boolean {
	let dir: string | undefined = cwd;
	const outer: Array<string | undefined> = [];
	for (const token of command.split(/([;&|\n()])/)) {
		if (token === "(") outer.push(dir);
		else if (token === ")") dir = outer.pop();
		const change = /^\s*(?:cd|pushd|popd)\b\s*(.*?)\s*$/.exec(token);
		if (change) {
			const target = change[1]!.replace(/^(["'])(.*)\1$/, "$2");
			dir = dir !== undefined && /^[\w./@+-]+$/.test(target) && target !== "-" ? path.resolve(dir, target) : undefined;
		}
		for (const match of token.matchAll(/\bnpx\s+(\S+)/g)) {
			const argument = match[1]!;
			if (/^(?:-y|--yes|-p|--package|-c|--call)(?:=|$)/.test(argument)) return true;
			if (argument.startsWith("-")) continue;
			if (dir === undefined || !isInstalledNpxTool(argument, dir)) return true;
		}
	}
	return false;
}

export function isNetworkCommand(command: string, cwd = process.cwd()): boolean {
	const normalized = normalizeShellCommand(command);
	const snapshotOperation = githubRepositorySnapshotOperation(normalized, cwd);
	const malformedSnapshotCommand = mentionsGithubRepositorySnapshotHelper(normalized) && snapshotOperation === undefined;
	return snapshotOperation === "acquire" || malformedSnapshotCommand || NETWORK_COMMAND_PATTERNS.some((re) => re.test(normalized))
		|| mayDownloadWithNpx(normalized, cwd);
}

// ── Shell classification exports ───────────────────────────────────────

export function isReadOnlyShellCommand(command: string, cwd = process.cwd()): boolean {
	const trimmed = command.trim();
	const snapshotOperation = githubRepositorySnapshotOperation(trimmed, cwd);
	if (snapshotOperation) return snapshotOperation === "list";
	if (mentionsGithubRepositorySnapshotHelper(trimmed)) return false;
	return READ_ONLY_COMMAND_RE.test(trimmed);
}

export function dangerousShellReason(command: string): string | undefined {
	return dangerousCommandReason(command) ?? undefined;
}

function loadGlobalExecPolicy(): ExecPolicyConfig {
	try {
		if (fs.existsSync(rulesFile())) {
			const data = JSON.parse(fs.readFileSync(rulesFile(), "utf-8"));
			return {
				rules: data.rules || [],
				defaultAction: data.defaultAction || "allow",
			};
		}
	} catch {
		// Corrupt file, start fresh.
	}
	return { rules: [], defaultAction: "allow" };
}

function isExecPolicyRule(value: unknown): value is ExecPolicyRule {
	return isRecord(value)
		&& typeof value.id === "string"
		&& typeof value.pattern === "string"
		&& typeof value.reason === "string"
		&& (value.action === "allow" || value.action === "prompt" || value.action === "block");
}

/** Execpolicy rules declared in the trusted project document. */
function projectExecPolicyRules(cwd: string, projectTrusted: boolean): ExecPolicyRule[] {
	const namespace = readProjectDocument(cwd, projectTrusted)?.execPolicy;
	if (!isRecord(namespace) || !Array.isArray(namespace.rules)) return [];
	return namespace.rules.filter(isExecPolicyRule);
}

export interface ExecPolicyLayerOptions {
	cwd?: string;
	projectTrusted?: boolean;
}

export interface ExecPolicyLayers {
	global: ExecPolicyConfig;
	/** Project rules; empty when the project is untrusted or declares none. */
	project: ExecPolicyRule[];
}

/**
 * Load both exec policy layers. The project layer is honored only for trusted
 * projects; `cwd` is required to resolve `.pi/pi-config.json`.
 */
export function loadExecPolicyLayers(options: ExecPolicyLayerOptions = {}): ExecPolicyLayers {
	const global = loadGlobalExecPolicy();
	return {
		global,
		project: options.cwd !== undefined
			? projectExecPolicyRules(options.cwd, options.projectTrusted === true)
			: [],
	};
}

/**
 * Merged exec policy: global rules are authoritative (evaluated first),
 * project rules fill gaps, and the global defaultAction decides leftovers.
 * A repo file can therefore add coverage but never neutralize a global rule.
 */
export function loadExecPolicy(options: ExecPolicyLayerOptions = {}): ExecPolicyConfig {
	const layers = loadExecPolicyLayers(options);
	return {
		rules: [...layers.global.rules, ...layers.project],
		defaultAction: layers.global.defaultAction,
	};
}

/** Write the project rule set, preserving sibling namespaces in the document. */
export function saveProjectExecPolicyRules(
	cwd: string,
	rules: ExecPolicyRule[],
	projectTrusted: boolean,
): void {
	mutateProjectNamespace(cwd, projectTrusted, "execPolicy", (namespace) => ({
		...namespace,
		rules,
	}));
}

export function saveExecPolicy(config: ExecPolicyConfig): void {
	const dir = path.dirname(rulesFile());
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(rulesFile(), JSON.stringify(config, null, 2));
}

export function evaluateExecPolicy(
	command: string,
	config: ExecPolicyConfig,
): { matched: boolean; action: ExecPolicyAction; rule?: ExecPolicyRule } {
	for (const rule of config.rules) {
		try {
			const regex = new RegExp(rule.pattern, "i");
			if (regex.test(command)) return { matched: true, action: rule.action, rule };
		} catch {
			// Invalid regexes are skipped; /execpolicy add validates new ones.
		}
	}
	return { matched: false, action: config.defaultAction };
}
