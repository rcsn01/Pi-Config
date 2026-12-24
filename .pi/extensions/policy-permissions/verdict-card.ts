import type { Theme } from "@earendil-works/pi-coding-agent";
import { Box, TruncatedText, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { renderTranscriptCard } from "../_shared/transcript-card.ts";
import { UI_GLYPHS } from "../_shared/ui-style.ts";

export interface VerdictEntryData {
	allowed?: boolean;
	title?: string;
	reason?: string;
	triggers?: string[];
	/** Set when the review covered several parallel calls. */
	calls?: number;
}

const CLASSIFIED_REASON = /^risk: (low|medium|high|critical) \| auth: (low|medium|high) \| /i;

/**
 * An auto-review verdict. Closed, it is one line: "Auto review - <reason>",
 * cut to the terminal width. Clicking it opens the full card (title, reason,
 * triggers); clicking again closes it. Ctrl+O (Pi's expand-all) opens it too.
 *
 * Pi calls the entry renderer again whenever the entry is invalidated, so the
 * click state lives in `openEntries`, keyed by entry id, not in the component.
 */
export class VerdictCard implements Component {
	private inner: Component;

	constructor(
		private readonly entryId: string,
		private readonly data: VerdictEntryData | undefined,
		private readonly expanded: boolean,
		private readonly theme: Theme,
		private readonly openEntries: Set<string>,
	) {
		this.inner = this.build();
	}

	isOpen(): boolean {
		return this.expanded || this.openEntries.has(this.entryId);
	}

	// Pi 1.x declares `readonly string[]`; the local 0.87 types use `string[]`.
	// Callers must not mutate the array either way.
	render(width: number): string[] {
		return this.inner.render(width) as string[];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (this.openEntries.has(this.entryId)) this.openEntries.delete(this.entryId);
		else this.openEntries.add(this.entryId);
		this.inner = this.build();
		return { handled: true };
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	private build(): Component {
		const { theme, data } = this;
		const allowed = data?.allowed === true;
		const reason = data?.reason ?? "No review reason provided.";

		if (!this.isOpen()) {
			const glyph = allowed
				? theme.fg("success", UI_GLYPHS.confirm)
				: theme.fg("error", UI_GLYPHS.cancel);
			// A denied group is not final: each of its calls is reviewed again on its own.
			const calls = data?.calls ? ` (${data.calls} calls${allowed ? "" : ", now checking each"})` : "";
			const line = `${glyph} ${theme.fg("accent", theme.bold(`Auto review${calls}`))} ${theme.fg("muted", "-")} ${theme.fg("customMessageText", reason)}`;
			const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
			box.addChild(new TruncatedText(line, 0, 0));
			return box;
		}

		const triggers = data?.triggers?.length ? `Triggers: ${data.triggers.join(", ")}` : undefined;
		return renderTranscriptCard(theme, {
			title: data?.title ?? "Command Review",
			state: allowed ? "success" : "error",
			body: CLASSIFIED_REASON.test(reason)
				? reason
				: `${reason}\n\nGuardian classification unavailable. Risk and authorization were not assessed.`,
			metadata: triggers ? [triggers] : undefined,
			expanded: true,
		});
	}
}
