import { declareProfileModelSlot } from "../_shared/profile-model-slots.ts";
import { isRecord } from "../_shared/settings-document.ts";
import type { AgentRegistry } from "./agent-registry.ts";
import type { SubagentChildExecution } from "./child-execution.ts";
import { createSubagentConfigStore, parseSubagentExtensionConfig } from "./config.ts";
import { formatContextWindow } from "./formatting.ts";
import { createSubagentsCommand } from "./model-commands.ts";

/** One-line summary of the `subagents` namespace in a Profile document. */
export function describeSubagentModels(document: Record<string, unknown>): string {
	const namespace = document.subagents;
	if (namespace === undefined) return "not set";
	if (!isRecord(namespace)) throw new Error('Subagent settings "subagents" must be a JSON object.');
	const config = parseSubagentExtensionConfig(namespace);
	const overrides = new Set([
		...Object.keys(config.agentModels),
		...Object.entries(config.agentThinkingLevels)
			.filter(([, level]) => level !== undefined)
			.map(([name]) => name),
		...Object.entries(config.agentContextWindows)
			.filter(([, contextWindow]) => contextWindow !== undefined)
			.map(([name]) => name),
	]).size;
	return [
		config.defaultModel ?? "agent defaults",
		config.defaultThinkingLevel ?? "Pi default thinking",
		...(config.defaultContextWindow === undefined ? [] : [formatContextWindow(config.defaultContextWindow)]),
		...(overrides > 0 ? [`${overrides} agent override${overrides === 1 ? "" : "s"}`] : []),
	].join(" · ");
}

/**
 * Declare the Subagents Profile model slot. Editing opens the interactive
 * `/subagents` configuration (all subagents or one agent) against a store
 * bound to the edited Profile document.
 */
export function declareSubagentsProfileSlot(dependencies: {
	registry: AgentRegistry;
	childExecution: SubagentChildExecution;
}): void {
	declareProfileModelSlot({
		id: "subagents",
		label: "Subagents",
		order: 30,
		describe: describeSubagentModels,
		async edit(ctx, settingsPath) {
			const command = createSubagentsCommand({
				registry: dependencies.registry,
				config: createSubagentConfigStore({ settingsPath }),
				childExecution: dependencies.childExecution,
			});
			await command.handler("", ctx);
		},
	});
}
