import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
	formatSelectorHint,
	renderSelectorFrame,
	UI_GLYPHS,
} from "./ui-style.ts";

export type GuiOptionListSelectionMode = "single" | "multiple";

export interface GuiOptionListOption<T extends string = string> {
	label: string;
	value: T;
	description?: string;
	checked?: boolean;
	disabled?: boolean;
	/** Render a blank, non-selectable row before this option in the TUI. */
	spacerBefore?: boolean;
}

export interface GuiOptionListRequest<T extends string = string> {
	title: string;
	message?: string;
	selectionMode?: GuiOptionListSelectionMode;
	options: Array<GuiOptionListOption<T>>;
}

/** A printable key that picks the highlighted option for a caller-defined action. */
export interface GuiOptionKeyAction<T extends string = string> {
	/** One printable character, e.g. "e". */
	key: string;
	/** Hint text, e.g. "edit". */
	description: string;
	/** Options the key applies to; it is ignored on other rows. Defaults to all. */
	appliesTo?: (value: T) => boolean;
}

/** The chosen option and, when an action key picked it, that key. */
export interface GuiOptionChoice<T extends string = string> {
	value: T;
	key?: string;
}

type UiContext = Pick<ExtensionContext, "hasUI" | "mode" | "ui">;

function fallbackLabel(option: GuiOptionListOption): string {
	const prefix = option.checked ? "● " : "  ";
	const suffix = option.checked ? " (current)" : "";
	const description = option.description ? ` — ${option.description}` : "";
	return `${prefix}${option.label}${description}${suffix}`;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function splitMessage(message: string | undefined): string[] {
	return message ? message.split("\n") : [];
}

function requestCustomSingleChoice<T extends string>(
	ctx: UiContext,
	request: Omit<GuiOptionListRequest<T>, "selectionMode">,
	keyActions: readonly GuiOptionKeyAction<T>[] = [],
): Promise<GuiOptionChoice<T> | undefined> | undefined {
	const custom = ctx.ui.custom;
	if (
		!ctx.hasUI
		|| ctx.mode !== "tui"
		|| typeof custom !== "function"
		|| (!request.options.some((option) => option.spacerBefore) && keyActions.length === 0)
	) return undefined;

	return custom<GuiOptionChoice<T> | undefined>((tui, theme, keybindings, done) => {
		const options = request.options.filter((option) => !option.disabled);
		let cursor = Math.max(0, options.findIndex((option) => option.checked));
		let scroll = 0;
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;
		const maxVisibleOptions = Math.max(6, Math.min(12, options.length));
		const invalidate = () => {
			cachedWidth = undefined;
			cachedLines = undefined;
		};
		const moveCursor = (next: number) => {
			cursor = (next + options.length) % options.length;
			if (cursor < scroll) scroll = cursor;
			if (cursor >= scroll + maxVisibleOptions) scroll = cursor - maxVisibleOptions + 1;
			invalidate();
			tui.requestRender();
		};

		return {
			render: (width: number) => {
				if (cachedLines && cachedWidth === width) return cachedLines;
				const body: string[] = [];
				const end = Math.min(options.length, scroll + maxVisibleOptions);
				for (let index = scroll; index < end; index++) {
					const option = options[index]!;
					if (option.spacerBefore) body.push("");
					const active = index === cursor;
					let line = truncateToWidth(`${active ? `${UI_GLYPHS.cursor} ` : "  "}${fallbackLabel(option)}`, width);
					if (active) line = theme.fg("accent", line);
					body.push(line);
				}
				if (options.length > maxVisibleOptions) {
					body.push(truncateToWidth(theme.fg("dim", `${scroll + 1}-${end} of ${options.length}`), width));
				}
				const hint = formatSelectorHint(keybindings, [
					{ keybindings: ["tui.select.up", "tui.select.down"], description: "navigate", fallback: "up/down" },
					{ keybindings: "tui.select.confirm", description: "select", fallback: "enter" },
					{ keybindings: "tui.select.cancel", description: "cancel", fallback: "escape" },
				]);
				const actionHint = keyActions.map((action) => ` · ${action.key} ${action.description}`).join("");
				const lines = renderSelectorFrame(theme, width, {
					title: request.title,
					subtitle: splitMessage(request.message),
					body,
					hint: `${hint}${actionHint}`,
				});
				cachedWidth = width;
				cachedLines = lines;
				return lines;
			},
			handleInput: (data: string) => {
				const current = options[cursor];
				if (keybindings.matches(data, "tui.select.up")) moveCursor(cursor - 1);
				else if (keybindings.matches(data, "tui.select.down")) moveCursor(cursor + 1);
				else if (matchesKey(data, Key.home)) moveCursor(0);
				else if (matchesKey(data, Key.end)) moveCursor(options.length - 1);
				else if (keybindings.matches(data, "tui.select.confirm")) done(current ? { value: current.value } : undefined);
				else if (keybindings.matches(data, "tui.select.cancel")) done(undefined);
				else if (current) {
					const action = keyActions.find((candidate) => candidate.key === data);
					if (action && (action.appliesTo?.(current.value) ?? true)) done({ value: current.value, key: action.key });
				}
			},
			invalidate,
		};
	});
}

function requestCustomChecklist<T extends string>(
	ctx: UiContext,
	request: Omit<GuiOptionListRequest<T>, "selectionMode">,
): Promise<T[] | undefined> | undefined {
	const custom = ctx.ui.custom;
	if (!ctx.hasUI || ctx.mode !== "tui" || typeof custom !== "function") return undefined;

	return custom<T[] | undefined>((tui, theme, keybindings, done) => {
		const options = request.options;
		const selected = new Set<T>(options.filter((option) => option.checked).map((option) => option.value));
		let cursor = 0;
		let scroll = 0;
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;

		const totalRows = options.length;
		const maxVisibleOptions = Math.max(6, Math.min(12, totalRows));
		const invalidate = () => {
			cachedWidth = undefined;
			cachedLines = undefined;
		};
		const renderRow = (index: number, width: number): string => {
			const active = index === cursor;
			let text: string;
			let disabled = false;

			const option = options[index]!;
			disabled = Boolean(option.disabled);
			const mark = selected.has(option.value) ? UI_GLYPHS.checked : UI_GLYPHS.unchecked;
			const description = option.description ? ` — ${option.description}` : "";
			text = `${mark} ${option.label}${description}${disabled ? " (disabled)" : ""}`;

			const prefix = active ? `${UI_GLYPHS.cursor} ` : "  ";
			let line = truncateToWidth(prefix + text, width);
			if (disabled) line = theme.fg("dim", line);
			else if (active) line = theme.fg("accent", line);
			return line;
		};
		const toggleCurrent = () => {
			const option = options[cursor];
			if (!option || option.disabled) return;
			if (selected.has(option.value)) selected.delete(option.value);
			else selected.add(option.value);
			invalidate();
			tui.requestRender();
		};
		const moveCursor = (next: number) => {
			if (totalRows === 0) return;
			cursor = clamp(next, 0, totalRows - 1);
			if (cursor < scroll) scroll = cursor;
			if (cursor >= scroll + maxVisibleOptions) scroll = cursor - maxVisibleOptions + 1;
			invalidate();
			tui.requestRender();
		};

		return {
			render: (width: number) => {
				if (cachedLines && cachedWidth === width) return cachedLines;
				const body: string[] = [];
				const end = Math.min(totalRows, scroll + maxVisibleOptions);
				for (let index = scroll; index < end; index++) {
					body.push(renderRow(index, width));
				}
				if (totalRows > maxVisibleOptions) {
					body.push(truncateToWidth(theme.fg("dim", `${scroll + 1}-${end} of ${totalRows}`), width));
				}
				const hint = formatSelectorHint(keybindings, [
					{ keybindings: ["tui.select.up", "tui.select.down"], description: "navigate", fallback: "up/down" },
					{ keybindings: "tui.select.confirm", description: "save", fallback: "enter" },
					{ keybindings: "tui.select.cancel", description: "cancel", fallback: "escape" },
				]);
				const lines = renderSelectorFrame(theme, width, {
					title: request.title,
					subtitle: splitMessage(request.message),
					body,
					hint: `${hint} · space toggle`,
				});
				cachedWidth = width;
				cachedLines = lines;
				return lines;
			},
			handleInput: (data: string) => {
				if (keybindings.matches(data, "tui.select.up")) moveCursor(cursor - 1);
				else if (keybindings.matches(data, "tui.select.down")) moveCursor(cursor + 1);
				else if (matchesKey(data, Key.home)) moveCursor(0);
				else if (matchesKey(data, Key.end)) moveCursor(totalRows - 1);
				else if (keybindings.matches(data, "tui.select.confirm")) done(Array.from(selected));
				else if (matchesKey(data, Key.space) || data === " ") toggleCurrent();
				else if (keybindings.matches(data, "tui.select.cancel")) done(undefined);
			},
			invalidate,
		};
	});
}

export async function pickGuiOption<T extends string>(
	ctx: UiContext,
	request: Omit<GuiOptionListRequest<T>, "selectionMode">,
): Promise<T | undefined> {
	return (await pickGuiOptionWithKeys(ctx, request, []))?.value;
}

/**
 * Single choice where extra printable keys can also pick the highlighted
 * option. Only the TUI list honors the keys; the plain select fallback
 * returns choices without a key.
 */
export async function pickGuiOptionWithKeys<T extends string>(
	ctx: UiContext,
	request: Omit<GuiOptionListRequest<T>, "selectionMode">,
	keyActions: readonly GuiOptionKeyAction<T>[],
): Promise<GuiOptionChoice<T> | undefined> {
	const customSingleChoice = requestCustomSingleChoice(ctx, request, keyActions);
	if (customSingleChoice) return customSingleChoice;

	const select = ctx.ui.select;
	if (typeof select !== "function") return undefined;
	const enabledOptions = request.options.filter((option) => !option.disabled);
	const labels = enabledOptions.map(fallbackLabel);
	const choice = await select(request.title, labels);
	if (!choice) return undefined;
	const value = enabledOptions[labels.indexOf(choice)]?.value;
	return value === undefined ? undefined : { value };
}

export async function pickGuiOptions<T extends string>(
	ctx: UiContext,
	request: Omit<GuiOptionListRequest<T>, "selectionMode">,
): Promise<T[] | undefined> {
	const customChecklist = requestCustomChecklist(ctx, request);
	if (customChecklist) return customChecklist;

	const select = ctx.ui.select;
	if (typeof select !== "function") {
		ctx.ui.notify("This UI does not support multiple-choice option lists.", "warning");
		return undefined;
	}

	const enabledOptions = request.options.filter((option) => !option.disabled);
	const selected = new Set<T>(enabledOptions.filter((option) => option.checked).map((option) => option.value));
	while (true) {
		const labels = [
			...enabledOptions.map((option) => fallbackLabel({ ...option, checked: selected.has(option.value) })),
			"✓ Save selected",
			"✗ Cancel",
		];
		const choice = await select(request.title, labels);
		if (!choice) return undefined;
		const saveIndex = enabledOptions.length;
		const cancelIndex = enabledOptions.length + 1;
		const index = labels.indexOf(choice);
		if (index === saveIndex) return Array.from(selected);
		if (index === cancelIndex) return undefined;
		const option = enabledOptions[index];
		if (!option) continue;
		if (selected.has(option.value)) selected.delete(option.value);
		else selected.add(option.value);
	}
}
