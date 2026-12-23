/** Makes ranges of editor text behave as one character, like Pi's own `[paste #N]` markers. */

export interface TextRange {
	readonly start: number;
	readonly end: number;
}

export interface TextSegment {
	readonly segment: string;
	readonly index: number;
	readonly input: string;
	readonly isWordLike?: boolean;
}

export type SegmentMode = "word" | "grapheme";

/**
 * Merge the segments inside each range into one. `ranges` must be sorted and
 * must not overlap.
 *
 * Pi's word movement skips a whole run of non-word segments, which would take
 * two adjacent placeholders at once. In word mode an empty word-like segment
 * therefore ends the run wherever a range touches other non-whitespace text.
 */
export function mergeAtomicRanges(
	segments: Iterable<TextSegment>,
	text: string,
	ranges: readonly TextRange[],
	mode: SegmentMode,
): Iterable<TextSegment> {
	if (ranges.length === 0) return segments;
	const boundaries = new Set(mode === "word" ? ranges.flatMap(({ start, end }) => [start, end]) : []);
	const merged: TextSegment[] = [];
	let next = 0;
	for (const segment of segments) {
		while (next < ranges.length && ranges[next]!.end <= segment.index) next++;
		const range = ranges[next];
		const inside = range !== undefined && segment.index >= range.start;
		if (inside && segment.index > range.start) continue;
		const { index } = segment;
		if (index > 0 && boundaries.has(index) && !/\s/.test(text.slice(index - 1, index + 1))) {
			merged.push({ segment: "", index, input: text, isWordLike: true });
		}
		merged.push(inside ? { segment: text.slice(range.start, range.end), index, input: text } : segment);
	}
	return merged;
}
