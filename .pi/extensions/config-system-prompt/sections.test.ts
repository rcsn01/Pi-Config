import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildGuidelines,
	GUIDELINES_SECTION,
	renderGuidelinesSection,
	type GuidelineSource,
} from "./sections.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Parity target: the pi build the user actually runs (the managed install's
 * current release), NOT the repo-pinned devDependency — their renderers can
 * differ. File-path imports bypass the package exports map. Skipped when the
 * managed install is unavailable.
 */
function runtimePiPromptPath(): string | undefined {
	try {
		const installRoot = join(homedir(), ".pi", "agent", "install");
		const version = readFileSync(join(installRoot, "current-version"), "utf-8").trim();
		return join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "system-prompt.js");
	} catch {
		return undefined;
	}
}
let buildSystemPrompt: ((options: Record<string, unknown>) => string) | undefined;
try {
	const runtimePath = runtimePiPromptPath();
	if (runtimePath) ({ buildSystemPrompt } = await import(/* @vite-ignore */ runtimePath));
} catch {
	buildSystemPrompt = undefined;
}

/** The user's real active tool set, mirroring their live prompt. */
const REAL_TOOLS = [
	"read",
	"bash",
	"edit",
	"write",
	"advisor",
	"ask_user",
	"subagent",
	"todo",
	"ddg_fetch",
	"ddg_search",
	"codemode",
];

const REAL_OPTIONS: GuidelineSource = {
	selectedTools: REAL_TOOLS,
	promptGuidelines: [
		"Use read to examine files instead of cat or sed.",
		"You can inspect PI_* environment variables for current model and session details.",
		"Use edit for precise changes (edits[].oldText must match exactly)",
		"Use write only for new files or complete rewrites.",
		"Use ask_user only when missing user input materially affects the work.",
		"Use subagents only when their final handoff will be substantially smaller.",
		"For non-trivial work with at least three distinct steps, create a todo list before implementation.",
	],
};

/** Extract the guidelines region of a stock pi build. */
function stockGuidelines(built: string): string {
	const marker = "<rules>\n";
	const start = built.indexOf(marker);
	const end = built.indexOf("\n</rules>", start);
	expect(start).toBeGreaterThan(-1);
	expect(end).toBeGreaterThan(start);
	return built.slice(start + marker.length, end);
}

describe.skipIf(!buildSystemPrompt)("parity with the runtime-installed pi", () => {
	it("matches pi's stock guideline rendering byte for byte (golden parity)", () => {
		const built = buildSystemPrompt!({ ...REAL_OPTIONS, cwd: "/tmp/probe" });
		expect(buildGuidelines(REAL_OPTIONS)).toBe(stockGuidelines(built));
	});

	it("matches pi's per-tool guideline order and cross-source deduplication", () => {
		const options: GuidelineSource = {
			selectedTools: ["read", "bash"],
			toolGuidelines: {
				bash: [" Bash rule ", "Read rule"],
				read: ["Read rule"],
				write: ["Inactive tool rule"],
			},
			promptGuidelines: ["Read rule", "User rule"],
		};
		const built = buildSystemPrompt!({ ...options, cwd: "/tmp/probe" });
		expect(buildGuidelines(options)).toBe(stockGuidelines(built));
		expect(buildGuidelines(options)).toContain("- Read rule\n- Bash rule\n- User rule");
		expect(buildGuidelines(options)).not.toContain("Inactive tool rule");
	});

	it("matches pi with no contributed guidelines", () => {
		const options: GuidelineSource = { selectedTools: ["read"] };
		const built = buildSystemPrompt!({ ...options, cwd: "/tmp/probe" });
		expect(buildGuidelines(options)).toBe(stockGuidelines(built));
	});

	it("matches pi's conditional file-operations guideline variants", () => {
		const cases: Array<{ tools: string[]; expected?: string }> = [
			{ tools: ["bash"], expected: "- Use bash for file operations like ls, rg, find" },
			{ tools: ["powershell"], expected: "- Use PowerShell for file operations like listing, searching, and finding files" },
			{ tools: ["bash", "powershell"], expected: "- Use bash or PowerShell for file operations like listing, searching, and finding files" },
			{ tools: ["bash", "grep"], expected: undefined },
			{ tools: ["read", "edit"], expected: undefined },
		];
		for (const { tools, expected } of cases) {
			const built = buildSystemPrompt!({ selectedTools: tools, cwd: "/tmp/probe" });
			const rendered = buildGuidelines({ selectedTools: tools });
			expect(rendered).toBe(stockGuidelines(built));
			if (expected === undefined) {
				expect(rendered).not.toContain("file operations like");
			} else {
				expect(rendered).toContain(expected);
			}
		}
	});

	it("renders no tool list (tool discovery rides on payload schemas)", () => {
		const rendered = buildGuidelines(REAL_OPTIONS);
		expect(rendered.startsWith("- Use bash for file operations like ls, rg, find\n")).toBe(true);
		expect(rendered).not.toContain("Available tools:");
		expect(rendered).not.toContain("In addition to the tools above");
		expect(rendered).not.toContain("- read: ");
	});
});

describe("buildGuidelines (self-contained)", () => {
	it("deduplicates and trims guideline bullets like pi", () => {
		const options: GuidelineSource = {
			selectedTools: ["read"],
			promptGuidelines: [
				"  Use read to examine files instead of cat or sed.  ",
				"Use read to examine files instead of cat or sed.",
				"",
				"   ",
				"Be concise in your responses",
			],
		};
		const rendered = buildGuidelines(options);
		const guidelineLines = rendered.split("\n");
		expect(guidelineLines).toEqual([
			"- Use read to examine files instead of cat or sed.",
			"- Be concise in your responses",
			"- Show file paths clearly when working with files",
		]);
	});

	it("always ends with the two always-on guidelines", () => {
		const rendered = buildGuidelines(REAL_OPTIONS);
		expect(rendered.endsWith("- Be concise in your responses\n- Show file paths clearly when working with files")).toBe(true);
	});
});

describe("guidelines section", () => {
	it("wraps the rules in pi's rules tag", () => {
		expect(renderGuidelinesSection("- A\n- B")).toBe("<rules>\n- A\n- B\n</rules>");
	});

	it.skipIf(!buildSystemPrompt)("renders as a tagged section after cwd and keeps other sections", () => {
		const rules = buildGuidelines(REAL_OPTIONS);
		const built = buildSystemPrompt!({
			...REAL_OPTIONS,
			customPrompt: "PERSONA.",
			cwd: "/tmp/probe",
			sections: { [GUIDELINES_SECTION]: renderGuidelinesSection(rules), codemode: "Namespaces: monitor" },
		});
		expect(built.startsWith("PERSONA.")).toBe(true);
		expect(built).toContain(`<tool_guidelines>\n<rules>\n${rules}\n</rules>\n</tool_guidelines>`);
		expect(built.indexOf("<tool_guidelines>")).toBeGreaterThan(built.indexOf("<cwd>"));
		expect(built).toContain("<codemode>\nNamespaces: monitor\n</codemode>");
		expect(built.split("<tool_guidelines>").length - 1).toBe(1);
	});
});

describe("SYSTEM.md contract", () => {
	it("starts with a standalone coding-agent role that does not depend on advisor", () => {
		const systemMd = readFileSync(join(projectRoot, "SYSTEM.md"), "utf-8");
		expect(systemMd.startsWith(
			"You are a coding agent operating inside pi. Your job is to inspect the repository, gather evidence, execute commands, edit files, and verify the result.",
		)).toBe(true);
		expect(systemMd.toLowerCase()).not.toContain("advisor");
	});
});