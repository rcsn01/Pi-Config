# config-system-prompt

Restores the dynamic `<rules>` system-prompt section that pi drops when
a custom prompt (`SYSTEM.md`, `--system-prompt`) replaces the default build.
The `<tools>` list is intentionally not restored. Tool discovery
rides on the provider payload's function schemas, so re-listing tools in the
prompt would duplicate them.

## Why

`buildSystemPrompt()` only renders those sections on its default path. With
`customPrompt` set, the prompt becomes: custom text → `APPEND_SYSTEM.md` →
`<project_context>` → skills → `<cwd>`, with no rules section.
Guidelines are genuinely dynamic (per-tool bullets, tool-conditional rules),
so they cannot be frozen into `SYSTEM.md` without going stale when active tools
change through profiles or plan-mode swaps like `bash` → `plan_bash`.

## How

`before_agent_start` runs each turn with `event.systemPromptOptions`, the
same structured data pi used to build the prompt. When a custom prompt is
present, the extension re-renders the guidelines from those options
(mirroring pi's stock rendering byte for byte) and stores them as the
`tool_guidelines` prompt section, which pi renders as
`<tool_guidelines>\n<rules>…</rules>\n</tool_guidelines>` after `<cwd>`.
Without a custom prompt the section is removed, since pi renders its own rules.

The extension never returns `systemPrompt`. A returned prompt forces the whole
text for the run: pi drops the sections other extensions add (codemode's tool
listing, for one) and the provider sees a new prompt prefix whenever it
changes. `goal-mode` (`goal` section), `tools-todo` (`todos` section), and
`plan-mode` follow the same rule; `runtime-sections.host.test.ts` checks them
together against the installed pi.

`/system-prompt` writes the fully composed prompt (after all extensions) to a
temp file for inspection.

## Extension tool policy

Extension tools in this repo intentionally register no `promptGuidelines` —
usage policy lives in each tool's `description`, so the model reads mechanics
and policy together at schema-evaluation time (pi still supports
`promptGuidelines` for tools that need prompt-side bullets). The restored
section therefore carries pi's builtin-tool bullets, the tool-conditional
file-operations bullet, and the always-on pair.

## Extension boundaries

This extension only restores Pi's generic dynamic guidelines. `tools-advisor`
activates its tool without rewriting the executor system prompt, so
`../SYSTEM.md` does not depend on advisor configuration.