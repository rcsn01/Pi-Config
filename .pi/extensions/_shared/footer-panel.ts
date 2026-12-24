/**
 * One panel drawn beneath the footer rows, shared by the extension that owns
 * its content and ui-footer, which owns the space.
 *
 * Extensions load with fresh jiti instances, so the slot lives on `globalThis`
 * (the same mechanism as `status-registry.ts`). When ui-footer is disabled no
 * host is attached, and the owner can draw the panel elsewhere instead.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";

export interface FooterPanel {
	render(width: number, theme: Theme): string[];
	/** A left click on one rendered line, counted from the panel's first. Returns true when it did something. */
	click?(line: number): boolean;
}

interface FooterPanelSlot {
	panel?: FooterPanel;
	hosts: Set<object>;
}

const SLOT_KEY = Symbol.for("pi-config.footer-panel.v1");

function slot(): FooterPanelSlot {
	const globals = globalThis as typeof globalThis & { [SLOT_KEY]?: FooterPanelSlot };
	return globals[SLOT_KEY] ??= { hosts: new Set() };
}

/** Show a panel until the returned function is called. The latest panel wins. */
export function setFooterPanel(panel: FooterPanel): () => void {
	slot().panel = panel;
	return () => {
		if (slot().panel === panel) slot().panel = undefined;
	};
}

export function renderFooterPanel(width: number, theme: Theme): string[] {
	return slot().panel?.render(width, theme) ?? [];
}

export function clickFooterPanel(line: number): boolean {
	return slot().panel?.click?.(line) ?? false;
}

/** Declare that a footer draws the panel. Returns the detach function. */
export function attachFooterPanelHost(): () => void {
	const host = {};
	slot().hosts.add(host);
	return () => { slot().hosts.delete(host); };
}

export function hasFooterPanelHost(): boolean {
	return slot().hosts.size > 0;
}
