import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";

type PromptOptions = {
	customPrompt?: string;
	selectedTools?: string[];
	toolSnippets?: Record<string, string>;
	promptGuidelines?: string[];
	sections: Record<string, string>;
};

type BeforeAgentStartHandler = (event: {
	systemPrompt: string;
	systemPromptOptions: PromptOptions;
}) => unknown;

function createPi() {
	const handlers = new Map<string, BeforeAgentStartHandler[]>();
	const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	return {
		handlers,
		commands,
		on: (event: string, handler: BeforeAgentStartHandler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand: (name: string, definition: { description: string; handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, definition);
		},
	};
}

const BASE_PROMPT =
	"You are an executor coding agent.\n\n<cwd>\n/tmp/probe\n</cwd>";

function options(overrides: Partial<PromptOptions> = {}): PromptOptions {
	return {
		customPrompt: "You are an executor coding agent.",
		selectedTools: ["read", "bash"],
		toolSnippets: {
			read: "Read file contents",
			bash: "Execute bash commands (ls, grep, find, etc.)",
		},
		promptGuidelines: ["Use read to examine files instead of cat or sed."],
		sections: {},
		...overrides,
	};
}

function loadHandler() {
	const pi = createPi();
	extension(pi as unknown as ExtensionAPI);
	const handlers = pi.handlers.get("before_agent_start");
	expect(handlers).toBeDefined();
	return handlers![0];
}

describe("before_agent_start handler", () => {
	it("adds the guidelines as a prompt section instead of forcing the prompt", () => {
		const handler = loadHandler();
		const systemPromptOptions = options();
		const result = handler({ systemPrompt: BASE_PROMPT, systemPromptOptions });
		expect(result).toBeUndefined();
		const section = systemPromptOptions.sections.tool_guidelines;
		expect(section.startsWith("<rules>\n")).toBe(true);
		expect(section.endsWith("\n</rules>")).toBe(true);
		expect(section).toContain("- Use read to examine files instead of cat or sed.");
		expect(section).toContain("- Use bash for file operations like ls, rg, find");
	});

	it("keeps sections other extensions added", () => {
		const handler = loadHandler();
		const systemPromptOptions = options({ sections: { codemode: "Namespaces: monitor" } });
		handler({ systemPrompt: BASE_PROMPT, systemPromptOptions });
		expect(systemPromptOptions.sections.codemode).toBe("Namespaces: monitor");
	});

	it("adds no tool list (tool discovery rides on payload schemas)", () => {
		const handler = loadHandler();
		const systemPromptOptions = options();
		handler({ systemPrompt: BASE_PROMPT, systemPromptOptions });
		expect(systemPromptOptions.sections.tool_guidelines).not.toContain("Available tools:");
		expect(systemPromptOptions.sections.tool_guidelines).not.toContain("- read: Read file contents");
	});

	it("removes the section when no custom prompt is set (pi already rendered the guidelines)", () => {
		const handler = loadHandler();
		const systemPromptOptions = options({ customPrompt: undefined, sections: { tool_guidelines: "stale" } });
		expect(handler({ systemPrompt: BASE_PROMPT, systemPromptOptions })).toBeUndefined();
		expect(systemPromptOptions.sections).not.toHaveProperty("tool_guidelines");
	});

	it("is stable under a repeated handler run", () => {
		const handler = loadHandler();
		const systemPromptOptions = options();
		handler({ systemPrompt: BASE_PROMPT, systemPromptOptions });
		const first = systemPromptOptions.sections.tool_guidelines;
		handler({ systemPrompt: BASE_PROMPT, systemPromptOptions });
		expect(systemPromptOptions.sections.tool_guidelines).toBe(first);
	});
});

describe("system-prompt command", () => {
	it("writes the current system prompt to a temp file and notifies", async () => {
		const pi = createPi();
		extension(pi as unknown as ExtensionAPI);
		const command = pi.commands.get("system-prompt");
		expect(command).toBeDefined();

		const marker = `system-prompt-test-${Date.now()}`;
		const notify = vi.fn();
		await command!.handler("", {
			getSystemPrompt: () => `PROMPT ${marker}`,
			hasUI: true,
			ui: { notify },
		});

		const written = readdirSync(tmpdir())
			.filter((name) => name.startsWith("pi-system-prompt-"))
			.map((name) => join(tmpdir(), name))
			.filter((path) => readFileSync(path, "utf-8").includes(marker));
		expect(written.length).toBeGreaterThan(0);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(written[0]), "info");
		rmSync(written[0]);
	});
});