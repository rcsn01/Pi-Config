import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import goalExtension from "./index.ts";

/** Replays the transcript's system messages into the tool set the request declares. */
function toolNames(context: unknown): string[] {
	const declared = new Set<string>();
	const messages = (context as { messages?: Array<Record<string, any>> }).messages ?? [];
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsRemoved ?? []) declared.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) declared.add(tool.name);
	}
	return [...declared];
}

async function firstRequestTools(prepare: (sessionManager: SessionManager) => void): Promise<string[]> {
	const cwd = process.cwd();
	const sessionManager = SessionManager.inMemory(cwd);
	prepare(sessionManager);
	const faux = fauxProvider({
		provider: "goal-tool-test",
		models: [{ id: "goal-tool-model", contextWindow: 100_000, maxTokens: 4_000 }],
	});
	const contexts: unknown[] = [];
	faux.setResponses([(context) => {
		contexts.push(context);
		return fauxAssistantMessage("Done.");
	}]);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [goalExtension],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		modelRuntime,
		model: faux.getModel("goal-tool-model"),
		resourceLoader,
		sessionManager,
		settingsManager,
	});
	try {
		await session.bindExtensions({});
		await session.prompt("Hello.");
		await session.waitForIdle();
		return toolNames(contexts[0]);
	} finally {
		session.dispose();
	}
}

function goalEntry(status: "active" | "paused") {
	return {
		action: "set",
		state: { goalId: "host-goal", objective: "Exercise tool gating", status, createdAt: 1, updatedAt: 1 },
	};
}

describe("goal tool declaration in an installed host", () => {
	it("does not declare the goal tool without a goal", async () => {
		const tools = await firstRequestTools(() => {});
		expect(tools).toContain("read");
		expect(tools).not.toContain("goal");
	});

	it("declares the goal tool when the session holds an active goal", async () => {
		const tools = await firstRequestTools((sessionManager) => {
			sessionManager.appendCustomEntry("goal-state", goalEntry("active"));
			sessionManager.appendCustomEntry("goal-runtime", {
				goalId: "host-goal",
				continuationRuns: 30,
				consecutiveNoProgressRuns: 0,
				consecutiveFailureRuns: 0,
				updatedAt: 1,
			});
		});
		expect(tools).toContain("goal");
	});

	it("does not declare the goal tool for a paused goal", async () => {
		const tools = await firstRequestTools((sessionManager) => {
			sessionManager.appendCustomEntry("goal-state", goalEntry("paused"));
		});
		expect(tools).not.toContain("goal");
	});
});
