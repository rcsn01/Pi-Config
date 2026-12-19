import * as path from "node:path";

const SECRET_PATTERNS: Array<[RegExp, string | ((match: string) => string)]> = [
	[/\b(sk-[A-Za-z0-9_-]{20,})\b/g, "sk-[REDACTED]"],
	[/\b(xox[baprs]-[A-Za-z0-9-]{20,})\b/g, "xox-[REDACTED]"],
	[/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, "gh_[REDACTED]"],
	[/\b(AKIA[0-9A-Z]{16})\b/g, "AKIA[REDACTED]"],
	[/\b([A-Za-z0-9+/]{32,}={0,2})\b/g, (m) => (looksLikeSecretBlob(m) ? "[REDACTED_SECRET]" : m)],
	[/(api[_-]?key|token|secret|password|passwd|pwd)(\s*[:=]\s*)([^\s'\"]+)/gi, "$1$2[REDACTED]"],
];

function looksLikeSecretBlob(value: string): boolean {
	if (value.length < 40) return false;
	if (/^[0-9]+$/.test(value)) return false;
	let classes = 0;
	if (/[a-z]/.test(value)) classes++;
	if (/[A-Z]/.test(value)) classes++;
	if (/[0-9]/.test(value)) classes++;
	if (/[+/=_-]/.test(value)) classes++;
	return classes >= 3;
}

export function redactSecrets(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
	}
	return out;
}

export function containsLikelySecret(text: string): boolean {
	return redactSecrets(text) !== text;
}

export function isSafeName(name: string): boolean {
	return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) && !name.includes("..");
}

export function safeJoin(baseDir: string, requested: string): string | null {
	const resolved = path.resolve(baseDir, requested);
	const base = path.resolve(baseDir);
	return resolved === base || resolved.startsWith(base + path.sep) ? resolved : null;
}

/**
 * Detect `rm` invoked with BOTH recursive and force flags (`-rf`/`-fr` in any
 * flag cluster, or split across separate flag tokens like `-r -f`).
 *
 * A regex like `rm\s+[^\n;|&]*-[^\n;|&]*f[^\n;|&]*r` bleeds into the path
 * argument (e.g. `rm -f /private/...` matches because the path contains an
 * "r"), so flags are parsed token-scoped instead: only the flag tokens
 * immediately following `rm` are inspected, and both `r` and `f` must be
 * present (avoids `-rr`/`-ff` false positives).
 */
export function isRecursiveForcedRm(command: string): boolean {
	// Scan every `rm` invocation in the command (compound commands like
	// `rm -f /x && rm -rf /y` must be caught too). Flag tokens may be quoted
	// (`rm "-rf" /x`) and may be split across tokens (`rm -r -f /x`).
	const re = /\brm\s+((?:["']?-[^\s;|&]*["']?\s*)+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(command)) !== null) {
		const flags = m[1].replace(/[\s"']/g, "").replace(/-/g, "");
		if (flags.includes("r") && flags.includes("f")) return true;
	}
	return false;
}

/** A word in command position: start of the command, after an operator, or after a prefix such as `sudo`. */
const AT_COMMAND = String.raw`(?:^|[;&|(\x60]\s*|\b(?:sudo|xargs|nohup|exec|time|env)\s+)`;
/** The rest of one simple command: stops at the next operator. */
const SAME_COMMAND = String.raw`[^;&|\n]*`;
/** `git` plus any global options before the subcommand, such as `-C <dir>`. */
const GIT = String.raw`\bgit(?:\s+-[Cc]\s+\S+|\s+--(?:git-dir|work-tree)=\S+|\s+--no-pager)*\s+`;

function commandPattern(source: string): RegExp {
	return new RegExp(source.replaceAll("<cmd>", AT_COMMAND).replaceAll("<args>", SAME_COMMAND).replaceAll("<git>", GIT));
}

export function dangerousCommandReason(command: string): string | null {
	const normalized = command.replace(/\\\n/g, " ").trim();
	if (isRecursiveForcedRm(normalized)) return "recursive forced deletion";
	const checks: Array<[RegExp, string]> = [
		[/\bsudo\b/, "sudo/elevated privileges"],
		[/\bcurl\b[^|]*\|\s*(?:ba)?sh\b|\bwget\b[^|]*\|\s*(?:ba)?sh\b/, "download piped to shell"],
		[/\bmkfs\b|\bdd\s+if=|:\(\)\s*\{\s*:\|:&\s*\}\s*;:/, "destructive system command"],
		[/\bshutdown\b|\breboot\b|\binit\s+0\b|\bkill\s+-9\s+1\b/, "system shutdown/process destruction"],
		[/>\s*\/(?:etc|System|Library|usr|bin|sbin)\b/, "writing to protected system path"],
		[commandPattern(String.raw`<git>push\b<args>\s(?:--force(?:-with-lease|-if-includes)?\b|-[a-zA-Z]*f\b|--delete\b|-d\b|--mirror\b|--prune\b|\+\S|:\S)`), "force push or remote ref deletion"],
		[commandPattern(String.raw`<git>(?:reset\b<args>\s--(?:hard|merge|keep)\b|clean\b<args>\s-[a-zA-Z]*f|checkout\b<args>\s(?:--\s+)?\.(?:\s|$)|restore\b<args>\s\.(?:\s|$)|stash\s+(?:drop|clear)\b|branch\b<args>\s-(?:D|[a-zA-Z]*d[a-zA-Z]*f)\b|filter-branch\b|filter-repo\b|reflog\s+(?:expire|delete)\b|update-ref\b<args>\s-d\b|worktree\s+remove\b<args>--force)`), "destructive git operation (discards work or rewrites history)"],
		[commandPattern(String.raw`<git>(?:remote\s+(?:add|set-url|remove|rm|rename)\b|config\b(?!<args>\s(?:--get(?:-all|-regexp)?|--list|-l)\b)<args>\s(?:--global|--system|--unset(?:-all)?|--add|--replace-all|core\.hooksPath|core\.sshCommand|credential\.|url\.|remote\.\S+\.url)\b)`), "changes git remotes or git configuration"],
		[commandPattern(String.raw`\bfind\b<args>\s(?:-delete\b|-exec(?:dir)?\s+(?:\S*/)?(?:rm|shred|unlink)\b)|\bxargs\b<args>\b(?:rm|shred|unlink)\b|\brsync\b<args>\s--delete|<cmd>(?:shred|srm)\b|<cmd>truncate\b<args>\s-s\s*0\b`), "bulk or irreversible deletion"],
		[commandPattern(String.raw`<cmd>(?:pkill|killall)\b|<cmd>kill\b(?!\s+-(?:0|l|L)\b)\s+\S`), "kills processes"],
		[commandPattern(String.raw`<cmd>crontab\b(?!\s+-l\b)|<cmd>launchctl\s+(?:load|bootstrap|enable|submit|kickstart)\b|<cmd>systemctl\b<args>\s(?:enable|start|restart|stop|disable|mask)\b|<cmd>ssh-copy-id\b|<cmd>ssh-add\b(?!\s+-[lL]\b)`), "adds or changes a persistent job, service, or key"],
		[/(?:^|\s)--no-verify\b|\bcurl\b[^;&|\n]*\s(?:-[a-zA-Z]*k\b|--insecure\b)|\bNODE_TLS_REJECT_UNAUTHORIZED=0|\bGIT_SSL_NO_VERIFY=|\bPYTHONHTTPSVERIFY=0|--dangerously-[a-z-]+|--no-sandbox\b|--allow-unauthenticated\b/, "disables a safety check or TLS verification"],
		[commandPattern(String.raw`\bgh\s+auth\s+token\b|\bgcloud\s+auth\s+print-(?:access|identity)-token\b|\baws\s+(?:sts\s+get-session-token|configure\s+(?:get|export-credentials))\b|\bsecurity\s+find-(?:generic|internet)-password\b<args>\s-[a-zA-Z]*w|\bkubectl\s+get\s+secrets?\b|\bop\s+(?:read|item\s+get)\b`), "prints a credential"],
		[commandPattern(String.raw`\b(?:npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgh\s+(?:release\s+(?:create|delete|upload)|repo\s+(?:create|delete|edit|rename)|gist\s+(?:create|edit)|secret\s+(?:set|delete)|workflow\s+(?:run|disable)|pr\s+merge)\b`), "publishes or changes shared remote state"],
	];
	for (const [pattern, reason] of checks) {
		if (pattern.test(normalized)) return reason;
	}
	return null;
}
