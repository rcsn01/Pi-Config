import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildGuidelines, GUIDELINES_SECTION, renderGuidelinesSection } from "./sections.ts";

/**
 * Restores the "Guidelines" system-prompt section that pi drops when a
 * custom prompt (SYSTEM.md, --system-prompt) replaces the default build.
 * The "Available tools" list is intentionally not restored: tool discovery
 * rides on the provider payload's function schemas. Guidelines are re-rendered
 * from systemPromptOptions every turn, so they stay truthful across profile
 * switches and plan-mode tool swaps.
 *
 * The guidelines go into a prompt section rather than a returned
 * `systemPrompt`: a returned prompt forces the whole text for the run, which
 * drops sections other extensions add (codemode's tool listing) and costs a
 * full cache miss whenever it changes.
 */
export default function configSystemPromptExtensionFactory(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		if (!options.customPrompt) {
			delete options.sections[GUIDELINES_SECTION];
			return;
		}
		options.sections[GUIDELINES_SECTION] = renderGuidelinesSection(buildGuidelines(options));
	});

	pi.registerCommand("system-prompt", {
		description: "Write the current system prompt to a temp file",
		handler: async (_args, ctx) => {
			const prompt = ctx.getSystemPrompt() ?? "";
			const path = join(tmpdir(), `pi-system-prompt-${Date.now()}.txt`);
			writeFileSync(path, prompt, { encoding: "utf-8" });
			if (ctx.hasUI) {
				ctx.ui.notify(`System prompt (${prompt.length} chars) written to ${path}`, "info");
			}
		},
	});
}
