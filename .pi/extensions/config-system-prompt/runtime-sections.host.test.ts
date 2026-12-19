import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * End-to-end check against the pi release the user runs (the managed
 * install's current version), not the pinned devDependency. Extensions that
 * shape the prompt must add sections instead of returning a forced
 * `systemPrompt`; a forced prompt drops sections other extensions add, such as
 * codemode's tool listing. Skipped when the managed install is unavailable.
 */
function runtimePackagesDir(): string | undefined {
	try {
		const installRoot = join(homedir(), ".pi", "agent", "install");
		const version = readFileSync(join(installRoot, "current-version"), "utf-8").trim();
		return join(installRoot, "releases", version, "node_modules", "@earendil-works");
	} catch {
		return undefined;
	}
}

const packagesDir = runtimePackagesDir();
let runtime: { ai: any; sdk: any } | undefined;
try {
	if (packagesDir) {
		runtime = {
			ai: await import(/* @vite-ignore */ join(packagesDir, "pi-ai", "dist", "index.js")),
			sdk: await import(/* @vite-ignore */ join(packagesDir, "pi-coding-agent", "dist", "index.js")),
		};
	}
} catch {
	runtime = undefined;
}

const extensionsDir = fileURLToPath(new URL("..", import.meta.url));

describe.skipIf(!runtime)("prompt sections in the installed pi runtime", () => {
	it("keeps codemode's section alongside the guidelines, goal, and plan-mode handlers", async () => {
		const { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } = runtime!.ai;
		const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = runtime!.sdk;
		const cwd = process.cwd();
		const faux = fauxProvider({ provider: "sections-test", models: [{ id: "sections-model", contextWindow: 100_000, maxTokens: 4_000 }] });
		const contexts: any[] = [];
		faux.setResponses([(context: unknown) => {
			contexts.push(context);
			return fauxAssistantMessage("Done.");
		}]);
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
			systemPrompt: "CUSTOM PROMPT",
			additionalExtensionPaths: ["config-system-prompt", "plan-mode", "goal-mode", "tools-todo", "tools-monitor"]
				.map((name) => join(extensionsDir, name)),
			extensionFactories: [createCodemodeExtension({ models: false })],
		});
		await resourceLoader.reload();
		expect(resourceLoader.getExtensions().errors).toEqual([]);

		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendCustomEntry("goal-state", {
			action: "set",
			state: { goalId: "g", objective: "Exercise sections", status: "active", createdAt: 1, updatedAt: 1 },
		});
		sessionManager.appendCustomEntry("goal-runtime", {
			goalId: "g",
			continuationRuns: 30,
			consecutiveNoProgressRuns: 0,
			consecutiveFailureRuns: 0,
			updatedAt: 1,
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			modelRuntime,
			model: faux.getModel("sections-model"),
			resourceLoader,
			sessionManager,
			settingsManager,
		});
		try {
			await session.bindExtensions({});
			await session.prompt("Hello.");
			await session.waitForIdle();

			const system = contexts[0].messages.find((message: any) => message.role === "system");
			expect(system.content).toBe("");
			expect(system.sections.preamble).toBe("CUSTOM PROMPT");
			expect(system.sections.tool_guidelines).toContain("<rules>\n- ");
			expect(system.sections.goal).toContain("## Active Goal");
			expect(system.sections.codemode).toContain("- monitor: Background commands and log watches");

			const declared = (system.toolsAdded ?? []).map((tool: any) => tool.name);
			expect(declared).toEqual(expect.arrayContaining(["codemode", "goal", "todo"]));
			expect(declared.filter((name: string) => name.startsWith("monitor_"))).toEqual([]);
		} finally {
			session.dispose();
		}
	});
});
