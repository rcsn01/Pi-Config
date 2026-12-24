export type AgentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentConfig {
	name: string;
	description: string;
	tools: string[];
	model: string;
	systemPrompt: string;
	filePath: string;
}

// Type aliases, not interfaces: snapshots flow into AgentToolResult.structuredContent,
// which requires JsonObject assignability (interfaces lack the implicit index signature).
export type AgentProgress = {
	agent: string;
	/**
	 * Authoritative lifecycle and terminal outcome. `pending` and `running` are
	 * nonterminal; `completed` and `failed` are terminal. Consumers must not
	 * infer outcome from AgentResult.exitCode or error text.
	 */
	status: "pending" | "running" | "completed" | "failed";
	task: string;
	currentTool?: string;
	currentToolArgs?: string;
	recentTools: Array<{ tool: string; args: string }>;
	toolCount: number;
	tokens: number;
	durationMs: number;
	lastMessage: string;
	error?: string;
};

export type SubagentTiming = {
	totalMs: number;
	startupMs?: number;
	/** Provider request and model generation time. This is not a measure of hidden reasoning alone. */
	modelPhaseMs: number;
	toolWallMs: number;
	/** repo_query wall time is a labeled subset of toolWallMs. */
	repoQueryWallMs: number;
	unclassifiedMs: number;
	repositoryQueries: number;
	repositoryOperations: number;
	partial: boolean;
	anomalyCount: number;
};

export type AgentResult = {
	agent: string;
	task: string;
	output: string;
	exitCode: number;
	progress: AgentProgress;
	model?: string;
	thinkingLevel?: AgentThinkingLevel;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		turns: number;
	};
	truncated?: boolean;
	originalOutputBytes?: number;
	/** Visual and programmatic diagnostics. Not appended to model-visible output. */
	timing?: SubagentTiming;
};

export type SubagentProgressEvent =
	| { type: "started"; agent: string; task: string }
	| { type: "tool_call"; agent: string; tool: string; args?: string }
	| { type: "tool_result"; agent: string; tool: string; args?: string }
	| { type: "message"; agent: string; message: string; tokens: number }
	| { type: "completed"; agent: string; result: AgentResult }
	| { type: "failed"; agent: string; result?: AgentResult; error: string };

export interface RunSubagentOptions {
	agent: string | AgentConfig;
	task?: string;
	prompt?: string;
	cwd: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxOutputBytes?: number;
	model?: string;
	thinkingLevel?: AgentThinkingLevel;
	/** Main-session namespace used only to derive an isolated child cache-affinity ID. */
	cacheAffinitySeed?: string;
	onUpdate?: (progress: AgentProgress) => void;
	/**
	 * Receives events in emission order. `started` precedes child work and one
	 * `completed` or `failed` event ends a child result. Execution waits for each
	 * returned promise. A rejected consumer rejects execution without changing
	 * the result status.
	 */
	onProgress?: (event: SubagentProgressEvent, progress?: AgentProgress) => void | Promise<void>;
}

export interface RunSubagentsParallelOptions {
	/** `description` is a short label for people; it never reaches the child. */
	tasks: Array<{ agent: string; description?: string; task?: string; prompt?: string; cwd?: string; model?: string; thinkingLevel?: AgentThinkingLevel }>;
	cwd: string;
	maxConcurrency?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxOutputBytes?: number;
	/** Main-session namespace shared by every child in this parallel invocation. */
	cacheAffinitySeed?: string;
	onUpdate?: (index: number, result: AgentResult) => void;
	/**
	 * Receives ordered, awaited progress for each child index. Different indices
	 * may interleave, and fail-fast batch rejection does not wait for other
	 * children to finish winding down.
	 */
	onProgress?: (index: number, event: SubagentProgressEvent, progress?: AgentProgress) => void | Promise<void>;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "repo_query", "ddg_search", "ddg_fetch"]);

/** Plan Mode's rule: only agents whose complete tool list is known to be read-only. */
export function isReadOnlySubagent(agent: AgentConfig): boolean {
	return agent.name !== "default" && agent.tools.every((tool) => READ_ONLY_TOOLS.has(tool));
}

export interface SubagentService {
	id: string;
	cancelBackgroundRuns?(reason: string): Promise<void>;
	registerAgent(config: AgentConfig): void;
	unregisterAgent(name: string): void;
	loadAgents(): AgentConfig[];
	/** Resolves with a terminal result whose status is `completed` or `failed`. */
	runSubagent(options: RunSubagentOptions): Promise<AgentResult>;
	/** Resolves with terminal results whose statuses are `completed` or `failed`. */
	runSubagentsParallel(options: RunSubagentsParallelOptions): Promise<AgentResult[]>;
}

const SERVICE_KEY = Symbol.for("pi-config.subagent-service.v1");

interface ServiceRegistry {
	service?: SubagentService;
}

const registry = getRegistry();

export function registerSubagentService(service: SubagentService): () => void {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(service.id)) {
		throw new Error(`Invalid subagent service id: ${service.id}`);
	}
	if (registry.service && registry.service.id !== service.id) {
		throw new Error(`Subagent service "${registry.service.id}" is already registered.`);
	}
	registry.service = service;
	return () => {
		if (registry.service === service) registry.service = undefined;
	};
}

export function getSubagentService(): SubagentService | undefined {
	return registry.service;
}

export function requireSubagentService(): SubagentService {
	const service = getSubagentService();
	if (!service) {
		throw new Error("Subagent service is unavailable. Enable and reload the tools-subagents extension.");
	}
	return service;
}

export function clearSubagentService(): void {
	registry.service = undefined;
}

function getRegistry(): ServiceRegistry {
	const globalRegistry = globalThis as typeof globalThis & { [SERVICE_KEY]?: ServiceRegistry };
	return globalRegistry[SERVICE_KEY] ??= {};
}