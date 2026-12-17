/**
 * Pure helpers for collapsed thinking previews: how pi groups thinking blocks
 * into runs, and the one-sentence preview of a run.
 */

/** Longest preview, in characters, before it is cut at a word boundary. */
export const MAX_PREVIEW_CHARS = 160;

interface ContentBlock {
	type: string;
	thinking?: unknown;
}

/**
 * The thinking text of each run, in the order pi draws them. Pi joins
 * consecutive thinking blocks into one run and skips runs whose blocks are all
 * empty; this mirrors that so run indexes line up with pi's rows.
 */
export function thinkingRuns(content: readonly ContentBlock[]): string[][] {
	const runs: string[][] = [];
	let current: string[] | undefined;
	for (const block of content) {
		if (block.type !== "thinking") {
			if (current && current.length > 0) runs.push(current);
			current = undefined;
			continue;
		}
		current ??= [];
		const text = typeof block.thinking === "string" ? block.thinking.trim() : "";
		if (text) current.push(text);
	}
	if (current && current.length > 0) runs.push(current);
	return runs;
}

function plainText(markdown: string): string {
	return markdown
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/`+([^`]*)`+/g, "$1")
		.replace(/(\*\*|__)(.+?)\1/g, "$2")
		.replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
		.replace(/^#{1,6}\s+/, "")
		.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** The first sentence of `text`, ignoring dots inside words, numbers, and paths. */
function firstSentence(text: string): string {
	const match = /^.*?[.!?](?=\s+[A-Z("'`*_]|\s*$)/.exec(text);
	return match ? match[0] : text;
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

/**
 * A one-sentence preview of a thinking run, in the spirit of Claude Code's
 * short thinking titles. It uses the newest block, so a run that is still
 * streaming shows what the model is doing now. A leading bold or heading line
 * is a title and is used as it is; otherwise the first sentence of the first
 * paragraph.
 */
export function thinkingPreview(run: readonly string[], max = MAX_PREVIEW_CHARS): string {
	const latest = run.at(-1)?.trim() ?? "";
	if (!latest) return "";
	const firstParagraph = latest.split(/\n\s*\n/)[0] ?? latest;
	const firstLine = firstParagraph.split("\n")[0]?.trim() ?? "";
	const title = /^(?:#{1,6}\s+.+|\*\*[^*]+\*\*|__[^_]+__)$/.test(firstLine) ? firstLine : undefined;
	const preview = title ? plainText(title) : firstSentence(plainText(firstParagraph));
	return truncate(preview, max);
}
