/**
 * Pure permission classification for the Safety Permissions extension.
 *
 * `classifyToolCall` classifies one tool call for the current mode into an
 * ordered verdict: block decisions and interaction asks (user prompts, Guardian
 * reviews) as data. It performs no interaction — the permission enforcement
 * lifecycle resolves asks through its adapter seam, in order, short-circuiting
 * on the first denial. Verdicts are precomputable from
 * (input, mode, cwd, execPolicy); the execpolicy no-UI fail-closed block stays
 * classification-side.
 */
import {
	dangerousShellReason,
	evaluateExecPolicy,
	extractExternalPathsFromCommand,
	githubRepositorySnapshotOperation,
	isNetworkCommand,
	isNetworkToolName,
	isReadOnlyShellCommand,
	mentionsGithubRepositorySnapshotHelper,
} from "../_shared/command-policy.ts";
import {
	ALL_PATH_TOOLS,
	PATH_READ_TOOLS,
	WRITE_TOOLS,
	extractPathsFromInput,
	isExternalWritePath,
	isPathWithinCwd,
	isSensitivePath,
	resolveToolPath,
} from "./path-policy.ts";
import type { EvaluateContext, GuardianTrigger, PermissionAsk, PermissionStep, ToolCallInput } from "./policy-types.ts";
import { protectedCommandTargets, protectedPathReason } from "./protected-paths.ts";

/** How much of a tool's input a Guardian review quotes. */
const INPUT_PREVIEW_CHARS = 2_000;

function inputPreview(input: unknown): string {
	const text = JSON.stringify(input ?? {}) ?? "{}";
	return text.length > INPUT_PREVIEW_CHARS ? `${text.slice(0, INPUT_PREVIEW_CHARS)}…[truncated]` : text;
}

/** MCP server tools are registered as `mcp__<server>__<tool>`. */
function isMcpToolName(toolName: string): boolean {
	return toolName.startsWith("mcp__");
}

function commandOf(input: ToolCallInput): string {
	return (input.input && typeof input.input === "object"
		? (input.input as Record<string, unknown>).command
		: undefined) as string | undefined ?? "";
}

/** User prompt: composes the final prompt text (body plus closing question); the denial record titles with the prompt; the reason comes from the approval result. */
function userAsk(
	title: string,
	body: string,
	denialMessage: string,
	fallback: string,
	question = "Proceed?",
): PermissionAsk {
	return {
		kind: "ask",
		channel: "user",
		title,
		message: `${body}\n\n${question}`,
		denial: { title, message: denialMessage },
		declinedReason: { kind: "fallback", reason: fallback },
	};
}

/** Guardian review: triggers travel with the ask; the denial record may differ from the prompt. */
function guardianAsk(
	title: string,
	message: string,
	triggers: readonly GuardianTrigger[],
	denialTitle: string,
	denialMessage: string,
	fallback: string,
): PermissionAsk {
	return {
		kind: "ask",
		channel: "guardian",
		title,
		message,
		triggers,
		denial: { title: denialTitle, message: denialMessage },
		declinedReason: { kind: "fallback", reason: fallback },
	};
}

/**
 * Tools that wrap a built-in capability are classified as that capability:
 * `monitor_start` runs its `command` like bash and follows its `log_path` like
 * a read. Anything else passes through unchanged.
 */
function asBuiltinCall(input: ToolCallInput): ToolCallInput {
	if (input.toolName !== "monitor_start") return input;
	const args = (input.input && typeof input.input === "object" ? input.input : {}) as Record<string, unknown>;
	if (typeof args.command === "string" && args.command.trim() !== "") {
		return { toolName: "bash", input: { command: args.command } };
	}
	if (typeof args.log_path === "string") return { toolName: "read", input: { path: args.log_path } };
	return input;
}

/**
 * Classify a tool call into an ordered verdict. Empty list = allowed by policy.
 * Order of checks preserved from the original handler:
 *  1. execpolicy (bash, all modes)
 *  2. read-only: block write/network tools + path containment
 *  3. default: sensitive-path reads
 *  4. bash: read-only-command check + dangerous/network/external-path
 *  5. default: network tools
 *  6. default/auto-review: external path writes
 */
export function classifyToolCall(
	originalInput: ToolCallInput,
	ctx: EvaluateContext,
): readonly PermissionStep[] {
	const input = asBuiltinCall(originalInput);
	const steps: PermissionStep[] = [];
	const { toolName } = input;
	const { mode, cwd, hasUI, execPolicy } = ctx;

	// ── ExecPolicy check (bash only, all modes) ────────────────────
	if (toolName === "bash") {
		const command = commandOf(input);
		const policy = evaluateExecPolicy(command, execPolicy);
		if (policy.matched || execPolicy.defaultAction !== "allow") {
			if (policy.action === "block") {
				steps.push({
					kind: "block",
					reason: `Execpolicy blocked: ${policy.rule?.reason || "default block"}`,
				});
			} else if (policy.action === "prompt") {
				if (!hasUI) {
					steps.push({
						kind: "block",
						reason: `Execpolicy requires prompt: ${policy.rule?.reason || "default prompt"}`,
					});
				} else {
					steps.push({
						kind: "ask",
						channel: "user",
						title: policy.matched ? "Execpolicy Check" : "Execpolicy - Default Prompt",
						message: `${policy.matched ? `Rule matched: ${policy.rule?.reason || policy.rule?.pattern}` : "No allow rule matched; default action is prompt."}\n\nCommand: ${command.slice(0, 200)}\n\nProceed?`,
						denial: { title: "Execpolicy Check", message: command.slice(0, 200) },
						declinedReason: { kind: "fixed", reason: "User declined via execpolicy prompt." },
					});
				}
			}
		}
	}

	// ── Read-only mode: block mutations ────────────────────────────
	if (mode === "read-only") {
		const readOnlySnapshotOperation = toolName === "bash" ? githubRepositorySnapshotOperation(commandOf(input), cwd) : undefined;

		// Block write/mutating tools entirely. Snapshot listing is a read-only
		// helper command even though it runs through the built-in bash tool.
		if (WRITE_TOOLS.has(toolName) && !(toolName === "bash" && readOnlySnapshotOperation === "list")) {
			steps.push({
				kind: "block",
				reason: `Approval mode is read-only. Tool \`${toolName}\` is blocked. Use /permissions default to allow modifications.`,
			});
		}

		// Block network tools
		if (isNetworkToolName(toolName)) {
			steps.push({
				kind: "block",
				reason: `Approval mode is read-only. Network tool \`${toolName}\` is blocked.`,
			});
		}

		// Restrict path-based read tools to cwd only
		if (ALL_PATH_TOOLS.has(toolName)) {
			const inputPaths = extractPathsFromInput(toolName, input.input);
			for (const inputPath of inputPaths) {
				if (!isPathWithinCwd(inputPath, cwd)) {
					steps.push({
						kind: "block",
						reason: `Read-only mode: path "${inputPath}" is outside current directory (${cwd}). Only paths within the workspace are accessible.`,
					});
				}
			}
		}
	}

	// ── Sensitive path reads for default ───────────────────────────
	if (mode === "default" && PATH_READ_TOOLS.has(toolName)) {
		const inputPaths = extractPathsFromInput(toolName, input.input);
		for (const inputPath of inputPaths) {
			if (inputPath && isSensitivePath(inputPath)) {
				const message = `Tool \`${toolName}\` appears to read a sensitive path.\n\nPath: ${inputPath}`;
				steps.push(userAsk("Sensitive Path", message, message, "Sensitive path access blocked."));
			}
		}
	}

	// ── Bash-specific checks across modes ──────────────────────────
	if (toolName === "bash") {
		const command = commandOf(input);
		const trimmedCmd = command.trim();
		const snapshotOperation = githubRepositorySnapshotOperation(trimmedCmd, cwd);
		const mentionsSnapshotHelper = mentionsGithubRepositorySnapshotHelper(trimmedCmd);

		// Do not let wrappers, aliases, path variants, or compound commands
		// bypass the helper's network/removal classifications.
		if ((mode === "default" || mode === "auto-review") && mentionsSnapshotHelper && !snapshotOperation) {
			steps.push({
				kind: "block",
				reason: "Unrecognized GitHub snapshot helper command. Use the exact command shown by the github-repo-explorer skill.",
			});
		}

		// Read-only bash: only read-only commands allowed
		if (mode === "read-only" && !isReadOnlyShellCommand(trimmedCmd, cwd)) {
			steps.push({
				kind: "block",
				reason: `Approval mode is read-only. Command blocked: ${trimmedCmd.slice(0, 80)}. Use /permissions default to allow writes.`,
			});
		}

		// Default & auto-review: dangerous commands need approval
		if (mode === "default" || mode === "auto-review") {
			const dangerReason = dangerousShellReason(trimmedCmd);
			const network = isNetworkCommand(trimmedCmd, cwd);
			const externalPaths = mode === "auto-review"
				? extractExternalPathsFromCommand(trimmedCmd, cwd)
				: [];
			const protectedTargets = mode === "auto-review" ? protectedCommandTargets(trimmedCmd, cwd) : [];

			if (mode === "auto-review") {
				// Batch every concern into ONE guardian review per command.
				const triggers: GuardianTrigger[] = [];
				const concerns: string[] = [];
				if (dangerReason) {
					triggers.push("dangerous");
					concerns.push(`- Dangerous: ${dangerReason}`);
				}
				if (network) {
					triggers.push("network");
					concerns.push("- Network: command may install/modify software outside the workspace");
				}
				if (snapshotOperation === "remove") {
					triggers.push("repository-snapshot-removal");
					concerns.push("- Repository snapshot removal: deletes a stored source snapshot");
				}
				if (externalPaths.length > 0) {
					triggers.push("external-path");
					const pathList = externalPaths.slice(0, 5).map((p) => `  - ${p}`).join("\n");
					const extra = externalPaths.length > 5 ? `\n  ... and ${externalPaths.length - 5} more` : "";
					concerns.push(`- External paths (outside workspace):\n${pathList}${extra}`);
				}
				if (protectedTargets.length > 0) {
					triggers.push("protected-path");
					const list = protectedTargets.map((target) => `  - ${target.path} (${target.reason})`).join("\n");
					concerns.push(`- Writes protected paths:\n${list}`);
				}
				if (triggers.length > 0) {
					const message = `Command: ${trimmedCmd}\n\nConcerns:\n${concerns.join("\n")}`;
					steps.push(guardianAsk("Command Review", message, triggers, "Command Review", message, "Auto-review: command blocked."));
				}
			} else {
				// Default mode: per-trigger user prompts (unchanged)
				if (dangerReason) {
					steps.push(userAsk(
						"Dangerous Command",
						`Default mode detected: ${dangerReason}\n\nCommand: ${trimmedCmd.slice(0, 200)}`,
						trimmedCmd.slice(0, 200),
						"Blocked.",
					));
				}
				if (network) {
					steps.push(userAsk(
						"Network Access",
						`Command appears to require network access.\n\nCommand: ${trimmedCmd.slice(0, 200)}`,
						trimmedCmd.slice(0, 200),
						"Network access blocked.",
					));
				}
				if (snapshotOperation === "remove") {
					steps.push(userAsk(
						"Repository Snapshot Removal",
						`This command deletes a stored repository source snapshot.\n\nCommand: ${trimmedCmd.slice(0, 200)}`,
						trimmedCmd.slice(0, 200),
						"Repository snapshot removal blocked.",
					));
				}
			}
		}
	}

	// ── Network tool checks for default ────────────────────────────
	if (mode === "default" && isNetworkToolName(toolName)) {
		const message = `Tool \`${toolName}\` requires network access.`;
		steps.push(userAsk("Network Tool", message, message, "Network access blocked."));
	}

	// ── Network and MCP tools for auto-review ───────────────────────
	// Their input can carry local data to another system, so the Guardian sees it.
	if (mode === "auto-review" && (isNetworkToolName(toolName) || isMcpToolName(toolName))) {
		const network = isNetworkToolName(toolName);
		const message = `Tool: ${toolName}\nInput: ${inputPreview(input.input)}\n\nConcerns:\n${network
			? "- Network: sends this input to an external service"
			: "- MCP tool: acts on an external system through a connected server"}`;
		steps.push(guardianAsk(
			network ? "Network Tool" : "MCP Tool",
			message,
			[network ? "network" : "mcp-tool"],
			network ? "Network Tool" : "MCP Tool",
			message,
			network ? "Auto-review: network tool blocked." : "Auto-review: MCP tool blocked.",
		));
	}

	// ── External path writes for default / auto-review ─────────────
	if ((mode === "default" || mode === "auto-review") &&
		(toolName === "write" || toolName === "edit")) {
		const inputPaths = extractPathsFromInput(toolName, input.input);

		if (mode === "auto-review") {
			// Batch every external path into ONE guardian review per tool call.
			const externalWrites: Array<{ path: string; detail: string }> = [];
			for (const inputPath of inputPaths) {
				if (!inputPath) continue;
				if (isExternalWritePath(inputPath)) {
					externalWrites.push({ path: inputPath, detail: `- ${inputPath} (outside the workspace)` });
				} else if (!isPathWithinCwd(inputPath, cwd)) {
					const resolved = resolveToolPath(inputPath, cwd);
					externalWrites.push({ path: inputPath, detail: `- ${inputPath} (resolved: ${resolved}, outside the workspace)` });
				}
			}
			const protectedWrites = inputPaths.flatMap((inputPath) => {
				const reason = inputPath ? protectedPathReason(inputPath, cwd) : undefined;
				return reason ? [{ path: inputPath, detail: `- ${inputPath} (${reason})` }] : [];
			});
			if (externalWrites.length > 0 || protectedWrites.length > 0) {
				const sections: string[] = [];
				const triggers: GuardianTrigger[] = [];
				if (externalWrites.length > 0) {
					triggers.push("external-write");
					sections.push(`Paths outside the workspace:\n${externalWrites.map((w) => w.detail).join("\n")}`);
				}
				if (protectedWrites.length > 0) {
					// The change itself decides whether a protected write weakens a guard.
					triggers.push("protected-path");
					sections.push(`Protected paths:\n${protectedWrites.map((w) => w.detail).join("\n")}`);
					sections.push(`Change: ${inputPreview(input.input)}`);
				}
				const first = externalWrites[0] ?? protectedWrites[0]!;
				steps.push(guardianAsk(
					externalWrites.length > 0 ? "External Write" : "Protected Path Write",
					sections.join("\n\n"),
					triggers,
					externalWrites.length > 0 ? "External Path" : "Protected Path",
					first.path,
					externalWrites.length > 0 ? "Auto-review: external write blocked." : "Auto-review: protected path write blocked.",
				));
			}
		} else {
			// Default mode: per-path user prompts (unchanged)
			for (const inputPath of inputPaths) {
				if (inputPath && isExternalWritePath(inputPath)) {
					steps.push(userAsk(
						"External Path",
						`Default mode: path "${inputPath}" is outside workspace.`,
						inputPath,
						"Write to external path blocked.",
						"Allow write?",
					));
				}
				// Also catch non-external paths that are still outside cwd
				if (inputPath && !isPathWithinCwd(inputPath, cwd) && !isExternalWritePath(inputPath)) {
					const resolved = resolveToolPath(inputPath, cwd);
					steps.push(userAsk(
						"External Path",
						`Default mode: path "${inputPath}" (resolved: ${resolved}) is outside workspace.`,
						inputPath,
						"Write to external path blocked.",
						"Allow write?",
					));
				}
			}
		}
	}

	return steps;
}
