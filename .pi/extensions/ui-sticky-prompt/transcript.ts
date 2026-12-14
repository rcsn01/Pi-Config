/**
 * Read-only access to pi's fullscreen transcript.
 *
 * Pi does not expose the transcript viewport to extensions. In fullscreen
 * mode the renderer keeps its last layout frame in the TypeScript-private
 * `currentLayout` field, which holds the primary transcript ScrollView and
 * the full transcript lines. Everything here is duck-typed: if a pi update
 * changes these internals, the reader returns undefined and the header stays
 * hidden instead of throwing.
 */

import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Component, ScrollView, TUI } from "@earendil-works/pi-tui";
import type { PromptBlock } from "./prompt-rows.ts";

interface LayoutBoxShape {
	readonly component?: Component;
	readonly rect?: { readonly width: number };
	readonly children?: readonly LayoutBoxShape[];
	readonly scrollView?: ScrollView;
	readonly scrollContentLines?: readonly string[];
}

interface FullscreenRendererShape {
	readonly mode?: string;
	readonly currentLayout?: {
		readonly root?: LayoutBoxShape;
		readonly primaryScrollView?: ScrollView;
	};
}

export interface TranscriptSnapshot {
	readonly scrollView: ScrollView;
	/** Full transcript content lines from the last rendered frame. */
	readonly lines: readonly string[];
	/** The transcript document component inside the ScrollView. */
	readonly content: Component;
	/** Width the document was rendered at. */
	readonly contentWidth: number;
}

function findScrollBox(box: LayoutBoxShape | undefined, scrollView: ScrollView): LayoutBoxShape | undefined {
	if (!box) return undefined;
	if (box.scrollView === scrollView) return box;
	for (const child of box.children ?? []) {
		const found = findScrollBox(child, scrollView);
		if (found) return found;
	}
	return undefined;
}

function isScrollView(value: unknown): value is ScrollView {
	const candidate = value as Partial<ScrollView> | undefined;
	return typeof candidate?.scrollTop === "number" &&
		typeof candidate.isFollowingEnd === "boolean" &&
		typeof candidate.scrollTo === "function";
}

export function readTranscript(tui: TUI): TranscriptSnapshot | undefined {
	const renderer = tui as unknown as FullscreenRendererShape;
	if (renderer.mode !== "fullscreen") return undefined;
	const frame = renderer.currentLayout;
	const scrollView = frame?.primaryScrollView;
	if (!isScrollView(scrollView)) return undefined;
	const box = findScrollBox(frame?.root, scrollView);
	const contentBox = box?.children?.[0];
	const lines = box?.scrollContentLines;
	if (!contentBox?.component || !contentBox.rect || !Array.isArray(lines)) return undefined;
	return { scrollView, lines, content: contentBox.component, contentWidth: contentBox.rect.width };
}

function isUserMessage(component: Component): boolean {
	return component instanceof UserMessageComponent || component.constructor?.name === "UserMessageComponent";
}

/** Collect user prompt components under the transcript document, in document order. */
export function collectPromptBlocks(content: Component, width: number): PromptBlock[] {
	const blocks: PromptBlock[] = [];
	const visit = (component: Component): void => {
		if (isUserMessage(component)) {
			const text = (component as unknown as { text?: unknown }).text;
			blocks.push({ lines: component.render(width), text: typeof text === "string" ? text : "" });
			return;
		}
		const children = (component as { children?: unknown }).children;
		if (Array.isArray(children)) for (const child of children) visit(child as Component);
	};
	visit(content);
	return blocks;
}
