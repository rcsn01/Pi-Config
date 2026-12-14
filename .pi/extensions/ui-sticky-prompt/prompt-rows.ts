import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** One user prompt as rendered in the transcript, in document order. */
export interface PromptBlock {
	/** The prompt component's rendered lines at the transcript content width. */
	readonly lines: readonly string[];
	/** Raw prompt text, used for the header label. */
	readonly text: string;
}

/** A user prompt located in the transcript content. */
export interface PromptRow {
	/** Content row of the prompt block's first line. */
	readonly row: number;
	readonly text: string;
}

function blockStartsAt(lines: readonly string[], block: readonly string[], row: number): boolean {
	for (let offset = 0; offset < block.length; offset++) {
		if (lines[row + offset] !== block[offset]) return false;
	}
	return true;
}

/**
 * Locate each prompt block in the transcript lines. Every prompt's first line
 * is the same padding row, so the whole block is compared. Blocks are in
 * document order, so each search starts after the previous match.
 */
export function locatePrompts(lines: readonly string[], blocks: readonly PromptBlock[]): PromptRow[] {
	const rows: PromptRow[] = [];
	let cursor = 0;
	for (const block of blocks) {
		if (block.lines.length === 0) continue;
		const last = lines.length - block.lines.length;
		for (let row = cursor; row <= last; row++) {
			if (!blockStartsAt(lines, block.lines, row)) continue;
			rows.push({ row, text: block.text });
			cursor = row + block.lines.length;
			break;
		}
	}
	return rows;
}

/** The newest prompt whose block starts above the viewport, or undefined. */
export function promptAbove(prompts: readonly PromptRow[], scrollTop: number): PromptRow | undefined {
	for (let index = prompts.length - 1; index >= 0; index--) {
		if (prompts[index]!.row < scrollTop) return prompts[index];
	}
	return undefined;
}

export interface HeaderStyle {
	readonly arrow: (text: string) => string;
	readonly background: (text: string) => string;
}

/** One full-width header row: an arrow, then the prompt text on one line. */
export function renderHeaderLine(text: string, width: number, style: HeaderStyle): string {
	if (width <= 0) return "";
	const label = text.replace(/\s+/g, " ").trim();
	const prefix = " ↑ ";
	const body = truncateToWidth(label, Math.max(0, width - visibleWidth(prefix) - 1), "…");
	const used = visibleWidth(prefix) + visibleWidth(body);
	const line = `${style.arrow(prefix)}${body}${" ".repeat(Math.max(0, width - used))}`;
	return truncateToWidth(style.background(line), width, "");
}
