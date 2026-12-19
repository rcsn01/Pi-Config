/**
 * File Picker Extension - Recreates Codex's @ file search in composer
 *
 * Type `@` in the composer followed by a search term, and this extension
 * intercepts the input to show a fuzzy file picker. Selecting a file inserts
 * its path into the prompt.
 *
 * No model-facing tool: the agent finds files with bash (`rg --files`, `fd`).
 *
 * Command:
 *   /files <query>    - Search workspace files and insert path
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverFiles } from "../_shared/file-discovery.ts";

async function findFiles(
	cwd: string,
	query: string,
	maxResults = 20,
	options: { includeHidden?: boolean; signal?: AbortSignal } = {},
): Promise<string[]> {
	return discoverFiles(cwd, {
		query,
		maxResults,
		includeHidden: options.includeHidden,
		signal: options.signal,
	});
}

export default function (pi: ExtensionAPI) {
	// ── Input interception for @ search ───────────────────────────────────

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return { action: "continue" };

		const text = event.text || "";
		// Check for @file pattern
		const match = text.match(/@(\S*)$/);
		if (!match) return { action: "continue" };

		const query = match[1];
		if (query.length === 0) return { action: "continue" };

		// If the query is short, don't interrupt
		if (query.length < 2) return { action: "continue" };

		if (!ctx.hasUI) return { action: "continue" };

		// Find matching files
		const files = await findFiles(ctx.cwd, query, 10);

		if (files.length === 0) return { action: "continue" };

		// Show file picker
		const choice = await ctx.ui.select(
			`Files matching "${query}"`,
			files.map((f) => `@${f}`),
		);

		if (choice) {
			// Replace the @query with the selected file
			const newText = text.replace(/@\S*$/, choice);
			return { action: "transform", text: newText };
		}

		return { action: "continue" };
	});

	// ── Command: /files ───────────────────────────────────────────────────

	pi.registerCommand("files", {
		description: "Search workspace files (fuzzy match)",
		handler: async (args, ctx) => {
			const raw = (args || "").trim();
			const includeHidden = raw.includes("--hidden") || raw.includes("--all");
			const query = raw.replace(/--hidden|--all/g, "").trim();
			if (!query) {
				ctx.ui.notify("Usage: /files <search-query>", "warning");
				return;
			}

			const files = await findFiles(ctx.cwd, query, 20, { includeHidden });
			if (files.length === 0) {
				ctx.ui.notify(`No files matching "${query}".`, "warning");
				return;
			}

			if (!ctx.hasUI) {
				ctx.ui.notify(files.join("\n"), "info");
				return;
			}

			const choice = await ctx.ui.select(
				`Files matching "${query}"`,
				files,
			);

			if (choice) {
				// Send the file as context
				pi.sendUserMessage(`Read and analyze this file: ${choice}`);
			}
		},
	});
}
