/**
 * Tool groups: runs of consecutive tool calls that pi draws next to each other.
 *
 * Pi draws each assistant message as its text and thinking, then one row per
 * tool call. A run therefore continues across assistant messages until one
 * of them has visible text or thinking, and it stops at anything else pi
 * draws in the transcript (user messages, shell `!` commands, summaries,
 * displayed custom messages and entries) and at tools that keep their own rows.
 */

/**
 * Custom session entries that an extension in this repo draws in the
 * transcript. Pi does not tell other extensions which entries have a renderer.
 */
export const VISIBLE_CUSTOM_ENTRY_TYPES: ReadonlySet<string> = new Set([
	"auto-review-verdict",
	"proposed-plan-display",
	"diagnostics-cache-effort-report-v1",
]);

export interface ToolMember {
	id: string;
	name: string;
}

export interface ToolGroup {
	/** The first member's tool call id. */
	id: string;
	members: ToolMember[];
}

export interface ToolPlacement {
	group: ToolGroup;
	index: number;
}

export type ToolStatus = "running" | "done" | "error";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether pi draws anything for this message above its tool rows. */
function hasVisibleContent(message: Record<string, unknown>): boolean {
	if (message.stopReason === "length") return true; // pi prints a truncation notice
	const content = Array.isArray(message.content) ? message.content : [];
	return content.some((block) => {
		if (!isRecord(block)) return false;
		if (block.type === "text") return typeof block.text === "string" && block.text.trim() !== "";
		// Shown in full, or as pi's "Thinking..." label when hidden.
		if (block.type === "thinking") return typeof block.thinking === "string" && block.thinking.trim() !== "";
		return false;
	});
}

function toolCalls(message: Record<string, unknown>): ToolMember[] {
	const content = Array.isArray(message.content) ? message.content : [];
	return content.flatMap((block) =>
		isRecord(block) && block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string"
			? [{ id: block.id, name: block.name }]
			: [],
	);
}

/** Whether a session entry adds something to the transcript that ends a run. */
function breaksRun(entry: Record<string, unknown>): boolean {
	if (entry.type === "compaction" || entry.type === "branch_summary") return true;
	if (entry.type === "custom_message") return entry.display !== false;
	if (entry.type === "custom") return typeof entry.customType === "string" && VISIBLE_CUSTOM_ENTRY_TYPES.has(entry.customType);
	return false;
}

/**
 * Group the tool calls of `entries` (pi's displayed context entries) plus the
 * assistant message still streaming, if it is not persisted yet.
 */
export function computeToolGroups(
	entries: readonly unknown[],
	streaming: unknown,
	keepsOwnRow: (toolName: string) => boolean,
): Map<string, ToolPlacement> {
	const placements = new Map<string, ToolPlacement>();
	let current: ToolGroup | undefined;
	const endRun = () => { current = undefined; };

	const addAssistant = (message: Record<string, unknown>) => {
		if (hasVisibleContent(message)) endRun();
		for (const member of toolCalls(message)) {
			if (placements.has(member.id)) continue;
			if (keepsOwnRow(member.name)) {
				endRun();
				continue;
			}
			current ??= { id: member.id, members: [] };
			placements.set(member.id, { group: current, index: current.members.length });
			current.members.push(member);
		}
	};

	const persisted = new Set<unknown>();
	for (const raw of entries) {
		if (!isRecord(raw)) continue;
		if (raw.type !== "message") {
			if (breaksRun(raw)) endRun();
			continue;
		}
		const message = raw.message;
		if (!isRecord(message)) continue;
		persisted.add(message);
		if (message.role === "assistant") addAssistant(message);
		else if (message.role === "toolResult") continue;
		else if (message.role === "custom") {
			if (message.display !== false) endRun();
		} else endRun();
	}

	if (isRecord(streaming) && streaming.role === "assistant" && !persisted.has(streaming)) {
		const calls = toolCalls(streaming);
		const alreadyPersisted = calls.length > 0 && calls.every((call) => placements.has(call.id));
		if (!alreadyPersisted) addAssistant(streaming);
	}
	return placements;
}

/** Tool results in `entries`, by tool call id. */
export function persistedStatuses(entries: readonly unknown[]): Map<string, ToolStatus> {
	const statuses = new Map<string, ToolStatus>();
	for (const raw of entries) {
		if (!isRecord(raw) || raw.type !== "message" || !isRecord(raw.message)) continue;
		const message = raw.message;
		if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
		statuses.set(message.toolCallId, message.isError === true ? "error" : "done");
	}
	return statuses;
}

interface Category {
	past: string;
	present: string;
	one: string;
	many: string;
}

const FILE = { one: "file", many: "files" };
const SHELL = { past: "Ran", present: "Running", one: "shell command", many: "shell commands" };
const SEARCH = { past: "Ran", present: "Running", one: "search", many: "searches" };

const CATEGORIES: Record<string, Category> = {
	read: { past: "Read", present: "Reading", ...FILE },
	edit: { past: "Edited", present: "Editing", ...FILE },
	write: { past: "Wrote", present: "Writing", ...FILE },
	bash: SHELL,
	safe_bash: SHELL,
	plan_bash: SHELL,
	grep: SEARCH,
	find: SEARCH,
	list_files: SEARCH,
	ls: { past: "Listed", present: "Listing", one: "directory", many: "directories" },
	ddg_search: { past: "Ran", present: "Running", one: "web search", many: "web searches" },
	ddg_fetch: { past: "Fetched", present: "Fetching", one: "page", many: "pages" },
	web_fetch: { past: "Fetched", present: "Fetching", one: "page", many: "pages" },
};

/** One clause of a summary: `verb count noun`, or `verb noun count times` for other tools. */
export interface SummaryPhrase {
	verb: string;
	count: number;
	noun: string;
	/** Other tools name the tool and count calls as "N times". */
	countsTimes: boolean;
}

export interface GroupSummary {
	phrases: SummaryPhrase[];
	running: boolean;
	failed: number;
}

export function summarizeGroup(
	members: readonly ToolMember[],
	statusOf: (id: string) => ToolStatus,
): GroupSummary {
	const byKey = new Map<string, { category?: Category; name: string; count: number; running: boolean }>();
	let failed = 0;
	let running = false;
	for (const member of members) {
		const status = statusOf(member.id);
		if (status === "error") failed++;
		if (status === "running") running = true;
		const category = CATEGORIES[member.name];
		const key = category ? `${category.past}|${category.one}` : `tool:${member.name}`;
		const entry = byKey.get(key) ?? { category, name: member.name, count: 0, running: false };
		entry.count++;
		entry.running ||= status === "running";
		byKey.set(key, entry);
	}
	const phrases = [...byKey.values()].map(({ category, name, count, running: phraseRunning }) => category
		? {
			verb: phraseRunning ? category.present : category.past,
			count,
			noun: count === 1 ? category.one : category.many,
			countsTimes: false,
		}
		: { verb: phraseRunning ? "Using" : "Used", count, noun: name, countsTimes: true });
	return { phrases, running, failed };
}

/** Plain-text summary, for tests and change detection. */
export function summaryText(summary: GroupSummary): string {
	const clauses = summary.phrases.map((phrase, index) => {
		const verb = index === 0 ? phrase.verb : phrase.verb.toLowerCase();
		if (!phrase.countsTimes) return `${verb} ${phrase.count} ${phrase.noun}`;
		return phrase.count > 1 ? `${verb} ${phrase.noun} ${phrase.count} times` : `${verb} ${phrase.noun}`;
	});
	let text = clauses.join(", ");
	if (summary.running) text += "…";
	if (summary.failed > 0) text += ` · ${summary.failed} failed`;
	return text;
}
