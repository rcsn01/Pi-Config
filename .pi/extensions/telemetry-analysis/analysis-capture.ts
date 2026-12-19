import { Buffer } from "node:buffer";
import type { ObservabilityEvent, ObservabilitySource } from "../_shared/observability.ts";
import {
	analyzePayload,
	apiLabelFor,
	normalizeUsage,
	reconcileCacheSections,
	supportsPrefixCacheEstimate,
	type PayloadSection,
	type UsageView,
} from "./payload.ts";

type OptionalSource<T> = T extends unknown ? Omit<T, "source"> & { source?: ObservabilitySource } : never;
export type AnalysisEvent = OptionalSource<ObservabilityEvent>;

export type AnalysisRequestActivityKind = "user-input" | "tool-result";
export type AnalysisResponseActivityKind = "thinking" | "tool-call-request" | "output";
export type AnalysisActivityKind = AnalysisRequestActivityKind | AnalysisResponseActivityKind;

export interface AnalysisActivity<K extends AnalysisActivityKind = AnalysisActivityKind> {
	kind: K;
	count: number;
	labels?: string[];
}

interface ActivityEvidence<K extends AnalysisActivityKind = AnalysisActivityKind> {
	kind: K;
	label?: string;
}

export interface AnalysisRecordSummary {
	sequence: number;
	/** Capture version of this record's last change; summaries since a version carry only newer records. */
	version: number;
	source: ObservabilitySource;
	run: number;
	turn: number;
	requestedAt: number;
	completedAt?: number;
	provider: string;
	api: string;
	model: string;
	apiLabel: string;
	status?: number;
	statusEvidence?: number[];
	stopReason?: string;
	state: "pending" | "complete";
	correlation: "exact" | "ambiguous";
	diagnostic?: string;
	fidelity: "exact-provider" | "pi-preparation";
	/** Size of this record's complete request and response JSON. Shared parts count once in `retainedBytes`. */
	bytes: number;
	usage?: UsageView;
	requestActivities: AnalysisActivity<AnalysisRequestActivityKind>[];
	responseActivities: AnalysisActivity<AnalysisResponseActivityKind>[];
}

export interface AnalysisRecord extends AnalysisRecordSummary {
	/** The request as compact JSON, byte-identical to `JSON.stringify(payload)`. */
	requestJson: string;
	assistantJson?: string;
	sections: PayloadSection[];
	cachePlacement?: "estimated";
	/** JSON pointer of the conversation array (`/messages` or `/input`), when the payload has one. */
	conversationPointer?: string;
	/** Leading conversation items identical to the previous request from the same source. */
	sharedPrefix?: number;
}

export interface AnalysisCaptureSummary {
	/** Changes on clear; a client holding another epoch needs the complete list. */
	epoch: number;
	version: number;
	/** True when `records` is the complete list rather than the records changed since a version. */
	complete: boolean;
	oldestSequence?: number;
	diagnostic?: string;
	retainedBytes: number;
	evicted: number;
	limits: { recordBytes: number; totalBytes: number; records: number };
	records: AnalysisRecordSummary[];
}

export interface AnalysisSummaryQuery {
	since?: number;
	epoch?: number;
}

export interface AnalysisCaptureOptions {
	maxRecordBytes?: number;
	maxTotalBytes?: number;
	maxRecords?: number;
	now?: () => number;
	notify?: (message: string) => void;
}

export interface AnalysisCapture {
	observe(event: AnalysisEvent): void;
	getSummary(query?: AnalysisSummaryQuery): AnalysisCaptureSummary;
	getRecord(sequence: number): AnalysisRecord | undefined;
	clear(): void;
}

const DEFAULT_SOURCE: ObservabilitySource = { channel: "main", invocationId: "main", displayLabel: "Main agent" };
const DEFAULT_RECORD_LIMIT = 64 * 1024 * 1024;
const DEFAULT_TOTAL_LIMIT = 256 * 1024 * 1024;
const DEFAULT_MAX_RECORDS = 500;
/** Allowance for a record's metadata (source, usage, activities) in the byte budget. */
const RECORD_OVERHEAD_BYTES = 1024;
const CONVERSATION_KEYS = ["messages", "input"] as const;
const REQUEST_ACTIVITY_ORDER: AnalysisRequestActivityKind[] = ["user-input", "tool-result"];
const RESPONSE_ACTIVITY_ORDER: AnalysisResponseActivityKind[] = ["thinking", "tool-call-request", "output"];

function recordValue(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function megabytes(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function addActivity<K extends AnalysisActivityKind>(
	activities: readonly AnalysisActivity<K>[],
	evidence: ActivityEvidence<K>,
	order: readonly K[],
): AnalysisActivity<K>[] {
	const existing = activities.find((activity) => activity.kind === evidence.kind);
	if (!existing) {
		return [...activities, {
			kind: evidence.kind,
			count: 1,
			...(evidence.label === undefined ? {} : { labels: [evidence.label] }),
		}].sort((left, right) => order.indexOf(left.kind) - order.indexOf(right.kind));
	}
	const labels = evidence.label === undefined
		? existing.labels
		: existing.labels?.includes(evidence.label)
			? existing.labels
			: [...(existing.labels ?? []), evidence.label];
	return activities.map((activity) => activity.kind === evidence.kind
		? { ...activity, count: activity.count + 1, ...(labels === undefined ? {} : { labels }) }
		: activity);
}

function classifyAssistantMessage(message: unknown): ActivityEvidence<AnalysisResponseActivityKind>[] {
	const assistant = recordValue(message);
	if (assistant?.role !== "assistant") return [];
	const activities: ActivityEvidence<AnalysisResponseActivityKind>[] = [];
	const content = assistant.content;
	const items = Array.isArray(content)
		? content
		: content === undefined || content === null
			? []
			: [{ type: "text", text: content }];
	for (const item of items) {
		if (typeof item === "string") {
			activities.push({ kind: "output" });
			continue;
		}
		const part = recordValue(item);
		if (!part) continue;
		const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
		if (type === "toolcall" || type === "tool_call" || type.includes("toolcall") || type.includes("functioncall")) {
			const name = typeof part.name === "string" ? part.name : undefined;
			activities.push({ kind: "tool-call-request", ...(name === undefined ? {} : { label: name }) });
		} else if (type.includes("thinking") || type.includes("reasoning")) {
			activities.push({ kind: "thinking" });
		} else if (type === "text" || type.includes("output") || typeof part.text === "string") {
			activities.push({ kind: "output" });
		}
	}
	const usage = recordValue(assistant.usage);
	if (typeof usage?.reasoning === "number" && Number.isFinite(usage.reasoning) && usage.reasoning > 0
		&& !activities.some((activity) => activity.kind === "thinking")) {
		activities.push({ kind: "thinking" });
	}
	return activities;
}

/** One distinct piece of payload JSON, shared by every record that sent it. */
interface Part {
	json: string;
	bytes: number;
	refs: number;
}

type PayloadShape =
	| { kind: "value"; part: Part }
	| { kind: "object"; entries: Array<[key: string, value: Part | Part[]]> };

interface StoredRecord {
	summary: AnalysisRecordSummary;
	shape: PayloadShape;
	requestBytes: number;
	assistantJson?: string;
	assistantBytes: number;
}

interface SourceState {
	run: number;
	turn: number;
	pendingRequestActivities: ActivityEvidence<AnalysisRequestActivityKind>[];
	turnRequestActivities: ActivityEvidence<AnalysisRequestActivityKind>[];
}

function shapeParts(shape: PayloadShape): Part[] {
	if (shape.kind === "value") return [shape.part];
	return shape.entries.flatMap(([, value]) => Array.isArray(value) ? value : [value]);
}

/** Rebuild the compact request JSON; equal to `JSON.stringify` of the captured payload. */
function rebuildJson(shape: PayloadShape): string {
	if (shape.kind === "value") return shape.part.json;
	return `{${shape.entries.map(([key, value]) => `${JSON.stringify(key)}:${Array.isArray(value)
		? `[${value.map((part) => part.json).join(",")}]`
		: value.json}`).join(",")}}`;
}

function shapeBytes(shape: PayloadShape): number {
	if (shape.kind === "value") return shape.part.bytes;
	let bytes = 2 + Math.max(0, shape.entries.length - 1);
	for (const [key, value] of shape.entries) {
		bytes += Buffer.byteLength(JSON.stringify(key)) + 1;
		bytes += Array.isArray(value)
			? 2 + Math.max(0, value.length - 1) + value.reduce((sum, part) => sum + part.bytes, 0)
			: value.bytes;
	}
	return bytes;
}

function conversationOf(shape: PayloadShape): { key: string; parts: Part[] } | undefined {
	if (shape.kind !== "object") return undefined;
	for (const key of CONVERSATION_KEYS) {
		const entry = shape.entries.find(([name]) => name === key);
		if (entry && Array.isArray(entry[1])) return { key, parts: entry[1] };
	}
	return undefined;
}

export function createAnalysisCapture(options: AnalysisCaptureOptions = {}): AnalysisCapture {
	const maxRecordBytes = options.maxRecordBytes ?? DEFAULT_RECORD_LIMIT;
	const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_TOTAL_LIMIT;
	const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
	const now = options.now ?? Date.now;
	let epoch = 1;
	let version = 0;
	let sequence = 0;
	let diagnostic: string | undefined;
	let evicted = 0;
	let partBytes = 0;
	let recordBytes = 0;
	const notified = new Set<string>();
	const parts = new Map<string, Part>();
	const records: StoredRecord[] = [];
	const sourceStates = new Map<string, SourceState>();
	let detailCache: { sequence: number; version: number; record: AnalysisRecord } | undefined;

	const retainedBytes = () => partBytes + recordBytes;
	const sourceKey = (source: ObservabilitySource) => `${source.channel}\u0000${source.invocationId}`;
	const stateFor = (source: ObservabilitySource) => {
		const key = sourceKey(source);
		let sourceState = sourceStates.get(key);
		if (!sourceState) {
			sourceState = { run: 0, turn: -1, pendingRequestActivities: [], turnRequestActivities: [] };
			sourceStates.set(key, sourceState);
		}
		return sourceState;
	};
	const find = (id: number) => records.find((record) => record.summary.sequence === id);
	const touch = (record: StoredRecord) => {
		record.summary.version = ++version;
	};

	/** Record a capture-level notice; each kind notifies the user once per epoch. */
	function notice(kind: string, message: string): void {
		diagnostic = message;
		version++;
		if (notified.has(kind)) return;
		notified.add(kind);
		options.notify?.(message);
	}

	function intern(json: string): Part {
		let part = parts.get(json);
		if (!part) {
			part = { json, bytes: Buffer.byteLength(json, "utf8"), refs: 0 };
			parts.set(json, part);
			partBytes += part.bytes;
		}
		part.refs++;
		return part;
	}

	function release(part: Part): void {
		if (--part.refs > 0) return;
		parts.delete(part.json);
		partBytes -= part.bytes;
	}

	/** Split a payload into shared parts. Throws when it cannot be serialized; nothing stays interned then. */
	function shapePayload(payload: unknown): PayloadShape {
		const interned: Part[] = [];
		const take = (json: string) => {
			const part = intern(json);
			interned.push(part);
			return part;
		};
		try {
			const root = recordValue(payload);
			if (!root || typeof root.toJSON === "function") {
				const json = JSON.stringify(payload);
				if (json === undefined) throw new Error("Value has no JSON representation.");
				return { kind: "value", part: take(json) };
			}
			const entries: Array<[string, Part | Part[]]> = [];
			for (const [key, value] of Object.entries(root)) {
				if (Array.isArray(value) && typeof (value as { toJSON?: unknown }).toJSON !== "function") {
					entries.push([key, value.map((item) => take(JSON.stringify(item) ?? "null"))]);
					continue;
				}
				const json = JSON.stringify(value);
				if (json !== undefined) entries.push([key, take(json)]);
			}
			return { kind: "object", entries };
		} catch (error) {
			for (const part of interned) release(part);
			throw error;
		}
	}

	function remove(index: number): StoredRecord {
		const [record] = records.splice(index, 1);
		for (const part of shapeParts(record!.shape)) release(part);
		recordBytes -= RECORD_OVERHEAD_BYTES + record!.assistantBytes;
		version++;
		return record!;
	}

	function enforceLimits(): void {
		let dropped = 0;
		while (records.length > 0 && (records.length > maxRecords || retainedBytes() > maxTotalBytes)) {
			remove(0);
			dropped++;
		}
		if (!dropped) return;
		evicted += dropped;
		notice("evicted", `Analysis dropped its ${evicted} oldest request${evicted === 1 ? "" : "s"} to stay within its limits (${maxRecords} requests, ${megabytes(maxTotalBytes)}).`);
	}

	function markAmbiguous(candidates: StoredRecord[], message: string, status?: number): void {
		for (const candidate of candidates) {
			const summary = candidate.summary;
			summary.correlation = "ambiguous";
			summary.diagnostic = summary.diagnostic ? `${summary.diagnostic} ${message}` : message;
			if (status !== undefined) summary.statusEvidence = [...(summary.statusEvidence ?? []), status];
			touch(candidate);
		}
	}

	function getSummary(query: AnalysisSummaryQuery = {}): AnalysisCaptureSummary {
		const complete = query.since === undefined || query.epoch !== epoch || query.since > version;
		const since = query.since ?? 0;
		return {
			epoch,
			version,
			complete,
			oldestSequence: records[0]?.summary.sequence,
			diagnostic,
			retainedBytes: retainedBytes(),
			evicted,
			limits: { recordBytes: maxRecordBytes, totalBytes: maxTotalBytes, records: maxRecords },
			records: (complete ? records : records.filter((record) => record.summary.version > since))
				.map((record) => ({ ...record.summary })),
		};
	}

	function getRecord(id: number): AnalysisRecord | undefined {
		const stored = find(id);
		if (!stored) return undefined;
		const summary = stored.summary;
		if (detailCache?.sequence === id && detailCache.version === summary.version) return detailCache.record;

		const requestJson = rebuildJson(stored.shape);
		let sections = analyzePayload(summary.api, JSON.parse(requestJson)).sections;
		let cachePlacement: "estimated" | undefined;
		if (summary.usage && supportsPrefixCacheEstimate(summary.api)) {
			const usage = summary.usage;
			sections = reconcileCacheSections(sections, usage.input + usage.cacheRead + usage.cacheWrite, usage.cacheRead);
			cachePlacement = "estimated";
		}

		const conversation = conversationOf(stored.shape);
		let sharedPrefix: number | undefined;
		if (conversation) {
			const index = records.indexOf(stored);
			const previous = records.slice(0, index).reverse()
				.find((record) => sourceKey(record.summary.source) === sourceKey(summary.source));
			const before = previous && conversationOf(previous.shape);
			if (before?.key === conversation.key) {
				sharedPrefix = 0;
				while (sharedPrefix < conversation.parts.length && conversation.parts[sharedPrefix] === before.parts[sharedPrefix]) sharedPrefix++;
			}
		}

		const record: AnalysisRecord = {
			...summary,
			requestJson,
			...(stored.assistantJson === undefined ? {} : { assistantJson: stored.assistantJson }),
			sections,
			...(cachePlacement ? { cachePlacement } : {}),
			...(conversation ? { conversationPointer: `/${conversation.key}` } : {}),
			...(sharedPrefix === undefined ? {} : { sharedPrefix }),
		};
		detailCache = { sequence: id, version: summary.version, record };
		return record;
	}

	function clear(): void {
		records.length = 0;
		parts.clear();
		partBytes = 0;
		recordBytes = 0;
		evicted = 0;
		diagnostic = undefined;
		notified.clear();
		sourceStates.clear();
		detailCache = undefined;
		epoch++;
		version++;
	}

	function observeRequest(event: Extract<AnalysisEvent, { type: "request" }>, eventSource: ObservabilitySource, sourceState: SourceState, at: number): void {
		if (sourceState.pendingRequestActivities.length) {
			sourceState.turnRequestActivities.push(...sourceState.pendingRequestActivities);
			sourceState.pendingRequestActivities = [];
		}
		const requestActivities = sourceState.turnRequestActivities.reduce<AnalysisActivity<AnalysisRequestActivityKind>[]>(
			(current, activity) => addActivity(current, activity, REQUEST_ACTIVITY_ORDER),
			[],
		);
		const id = ++sequence;
		let shape: PayloadShape;
		try {
			shape = shapePayload(event.payload);
		} catch (error) {
			notice("serialization", `Request ${id} was not captured: JSON serialization failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const requestBytes = shapeBytes(shape);
		if (requestBytes > maxRecordBytes) {
			for (const part of shapeParts(shape)) release(part);
			notice("record-limit", `Request ${id} was not captured: its ${megabytes(requestBytes)} payload exceeds the ${megabytes(maxRecordBytes)} per-request limit.`);
			return;
		}
		const stored: StoredRecord = {
			shape,
			requestBytes,
			assistantBytes: 0,
			summary: {
				sequence: id, version: ++version, source: { ...eventSource }, run: sourceState.run, turn: sourceState.turn,
				requestedAt: at, provider: event.provider, api: event.api, model: event.model, apiLabel: apiLabelFor(event.api),
				state: "pending", correlation: "exact", fidelity: event.fidelity ?? "exact-provider", bytes: requestBytes,
				requestActivities, responseActivities: [],
			},
		};
		records.push(stored);
		recordBytes += RECORD_OVERHEAD_BYTES;
		enforceLimits();
	}

	function observeAssistant(event: Extract<AnalysisEvent, { type: "assistant" }>, candidates: StoredRecord[], at: number): void {
		if (candidates.length === 0) return;
		const target = candidates.at(-1)!;
		if (candidates.length > 1) {
			markAmbiguous(candidates, `Assistant output had ${candidates.length} request candidates; attached to the latest by event order.`);
		}
		let json: string | undefined;
		try {
			json = JSON.stringify(event.message);
		} catch (error) {
			markAmbiguous([target], `JSON serialization failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const summary = target.summary;
		const message = recordValue(event.message);
		const usage = normalizeUsage(message?.usage);
		summary.completedAt = at;
		summary.state = "complete";
		summary.usage = usage;
		if (typeof message?.stopReason === "string") summary.stopReason = message.stopReason;
		for (const activity of classifyAssistantMessage(event.message)) {
			summary.responseActivities = addActivity(summary.responseActivities, activity, RESPONSE_ACTIVITY_ORDER);
		}
		const assistantBytes = json === undefined ? 0 : Buffer.byteLength(json, "utf8");
		if (target.requestBytes + assistantBytes > maxRecordBytes) {
			const note = `The ${megabytes(assistantBytes)} response exceeds the per-request limit and was not kept.`;
			summary.diagnostic = summary.diagnostic ? `${summary.diagnostic} ${note}` : note;
		} else if (json !== undefined) {
			target.assistantJson = json;
			target.assistantBytes = assistantBytes;
			recordBytes += assistantBytes;
			summary.bytes = target.requestBytes + assistantBytes;
		}
		touch(target);
		enforceLimits();
	}

	function observe(event: AnalysisEvent): void {
		const at = event.at ?? now();
		const eventSource = event.source ?? DEFAULT_SOURCE;
		const sourceState = stateFor(eventSource);
		if (event.type === "agent_start") {
			sourceState.run++;
			sourceState.turn = -1;
			sourceState.pendingRequestActivities = [];
			sourceState.turnRequestActivities = [];
			return;
		}
		if (event.type === "turn_start") {
			if (sourceState.turn !== event.turnIndex) sourceState.turnRequestActivities = [];
			sourceState.turn = event.turnIndex;
			return;
		}
		if (event.type === "request") {
			observeRequest(event, eventSource, sourceState, at);
			return;
		}
		if (event.type === "activity") {
			const activity = event.activity;
			if (activity.kind === "user-input") {
				sourceState.pendingRequestActivities.push({ kind: "user-input" });
			} else if (activity.kind === "tool-result") {
				sourceState.pendingRequestActivities.push({ kind: "tool-result", label: activity.toolName });
			}
			return;
		}
		const key = sourceKey(eventSource);
		const candidates = records.filter((record) =>
			sourceKey(record.summary.source) === key
			&& record.summary.run === sourceState.run
			&& record.summary.turn === sourceState.turn
			&& record.summary.state === "pending",
		);
		if (event.type === "response") {
			const statusCandidates = candidates.filter((record) => record.summary.status === undefined);
			if (statusCandidates.length === 0) return;
			if (statusCandidates.length > 1) {
				markAmbiguous(statusCandidates, `HTTP status ${event.status ?? "unknown"} had ${statusCandidates.length} candidates and was not assigned to one request.`, event.status);
				return;
			}
			statusCandidates[0]!.summary.status = event.status;
			touch(statusCandidates[0]!);
			return;
		}
		if (event.type === "assistant") observeAssistant(event, candidates, at);
	}

	return { observe, getSummary, getRecord, clear };
}
