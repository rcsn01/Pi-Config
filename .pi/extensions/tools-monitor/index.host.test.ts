import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import monitorExtension from "./index.ts";

/** Replays the transcript's system messages into the tool set the request declares. */
function declaredTools(context: unknown): string[] {
	const declared = new Set<string>();
	for (const message of (context as { messages?: Array<Record<string, any>> }).messages ?? []) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsRemoved ?? []) declared.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) declared.add(tool.name);
	}
	return [...declared];
}

describe("monitor tools in an installed host", () => {
	it("stay undeclared but reachable through codemode", async () => {
		const cwd = process.cwd();
		const faux = fauxProvider({
			provider: "monitor-test",
			models: [{ id: "monitor-test-model", contextWindow: 100_000, maxTokens: 4_000 }],
		});
		const contexts: unknown[] = [];
		faux.setResponses([
			(context) => {
				contexts.push(context);
				return fauxAssistantMessage(
					[fauxToolCall("codemode", {
						code: "const docs = await describeTool(\"monitor_start\"); const status = await tools.monitor_status({}); return { docs, status };",
					})],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				contexts.push(context);
				return fauxAssistantMessage("Done.");
			},
		]);
		const modelRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, defaultTools: ["+codemode"] });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [createCodemodeExtension({ models: false }), monitorExtension],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			modelRuntime,
			model: faux.getModel("monitor-test-model"),
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		try {
			await session.bindExtensions({});
			await session.prompt("Check monitors.");
			await session.waitForIdle();

			expect(contexts).toHaveLength(2);
			const tools = declaredTools(contexts[0]);
			expect(tools).toContain("codemode");
			expect(tools.filter((name) => name.startsWith("monitor_"))).toEqual([]);
			// The namespace line in the `<codemode>` prompt section is rendered by pi 1.10+;
			// the pinned dev dependency (1.2.0) does not list deferred namespaces.

			const result = JSON.stringify(contexts[1]);
			expect(result).toContain("monitor_start");
			expect(result).toContain("No monitors.");
		} finally {
			session.dispose();
		}
	});
});
