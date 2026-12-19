import { AssistantMessageComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { thinkingPreview, thinkingRuns } from "./preview.ts";

/**
 * Thinking previews.
 *
 * With thinking hidden, pi shows every collapsed thinking run as the same
 * label ("Thinking..."). This extension replaces that label with a
 * one-sentence preview of the run, like Claude Code's short thinking lines.
 * Clicking the row (or Ctrl+T) still shows the full text pi received. For
 * Claude and OpenAI models that full text is the provider's thinking summary;
 * for local models it is the raw thinking.
 *
 * Pi lets extensions set only one label for all runs, so this wraps pi's
 * AssistantMessageComponent.updateContent and rewrites each collapsed row
 * after pi builds it. When pi's component no longer has the expected shape,
 * the wrapper changes nothing and pi's own label stays.
 */

const ORIGINAL = Symbol.for("pi-config.ui-thinking-preview.original-update-content");

interface LabelRow {
	text: string;
	setText(text: string): void;
}

interface Region {
	child: unknown;
	onMouse: unknown;
}

/** The parts of pi's AssistantMessageComponent this extension reads. */
export interface AssistantInternals {
	contentContainer?: { children?: unknown };
	hiddenThinkingLabel?: unknown;
	lastMessage?: { content?: unknown };
}

function isRegion(value: unknown): value is Region {
	return typeof value === "object" && value !== null && "child" in value && typeof (value as Region).onMouse === "function";
}

/** A collapsed row is a styled Text: its text carries ANSI styling around the label. A visible run is Markdown. */
function isLabelRow(value: unknown, label: string): value is LabelRow {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Partial<LabelRow>;
	return typeof row.text === "string" && typeof row.setText === "function" && row.text.includes("\x1b[") && row.text.includes(label);
}

/**
 * Rewrite the collapsed thinking rows of one rendered assistant message.
 * Returns false, leaving the component untouched, when its shape is not the
 * one this extension knows.
 */
export function applyThinkingPreviews(component: AssistantInternals): boolean {
	const label = component.hiddenThinkingLabel;
	const content = component.lastMessage?.content;
	const children = component.contentContainer?.children;
	if (typeof label !== "string" || !label.trim() || !Array.isArray(content) || !Array.isArray(children)) return false;
	const runs = thinkingRuns(content);
	const regions = children.filter(isRegion);
	if (regions.length !== runs.length) return false;
	regions.forEach((region, index) => {
		const row = region.child;
		if (!isLabelRow(row, label)) return;
		const preview = thinkingPreview(runs[index]!);
		if (preview) row.setText(row.text.replace(label, () => preview));
	});
	return true;
}

type UpdateContent = (this: AssistantInternals, ...args: unknown[]) => unknown;
type PatchTarget = { updateContent?: UpdateContent; [ORIGINAL]?: UpdateContent };

/**
 * Wrap `updateContent` on pi's assistant message prototype. Installing again
 * (after /reload) replaces the previous wrapper. Returns the uninstaller, or
 * undefined when pi's component has no `updateContent`.
 */
export function installThinkingPreviews(prototype: object = AssistantMessageComponent.prototype): (() => void) | undefined {
	const target = prototype as PatchTarget;
	const original = target[ORIGINAL] ?? target.updateContent;
	if (typeof original !== "function") return undefined;
	const wrapped: UpdateContent = function (this: AssistantInternals, ...args: unknown[]) {
		const result = original.apply(this, args);
		try {
			applyThinkingPreviews(this);
		} catch {
			// Keep pi's own label.
		}
		return result;
	};
	target[ORIGINAL] = original;
	target.updateContent = wrapped;
	return () => {
		if (target.updateContent !== wrapped) return;
		target.updateContent = original;
		delete target[ORIGINAL];
	};
}

export function createThinkingPreviewExtension(prototype?: object) {
	return function thinkingPreviewExtension(pi: ExtensionAPI): void {
		let uninstall: (() => void) | undefined;
		let warned = false;
		// Pi starts extensions (session_start) before it draws the transcript.
		pi.on("session_start", (_event, ctx) => {
			uninstall ??= installThinkingPreviews(prototype);
			if (!uninstall && !warned && ctx.hasUI) {
				warned = true;
				ctx.ui.notify("Thinking previews are unavailable in this pi version; collapsed thinking keeps pi's label.", "warning");
			}
		});
		pi.on("session_shutdown", () => {
			uninstall?.();
			uninstall = undefined;
		});
	};
}

export default createThinkingPreviewExtension();
