# Tools Subagents

A Pi extension that runs specialized agents in isolated child Pi processes and provides background run controls.

| Agent | Tools | Purpose |
|---|---|---|
| **default** | read, bash | Small general delegated tasks |
| **explorer** | read, grep, find, ls, repo_query | Read-only codebase investigation |
| **researcher** | ddg_search, ddg_fetch | Web research and synthesis |
| **worker** | read, write, edit, safe_bash | Workflow-only implementation and verification |
| **judge** | read | Workflow-only rubric-based evaluation |

The public `subagent` tool exposes `default`, `explorer`, and `researcher`. It rejects direct calls to the workflow-only `worker` and `judge` agents. Workflows invoke those agents through the shared subagent service.

The researcher uses the local `ddg_search` and `ddg_fetch` extensions. The worker uses the bundled `safe_bash` tool.

## Usage

**Single invocation:**

```json
{
  "tasks": [
    { "agent": "explorer", "task": "Find all auth-related files in src/" }
  ]
}
```

**Parallel invocation:**

```json
{
  "tasks": [
    { "agent": "explorer", "task": "Map the database layer" },
    { "agent": "researcher", "task": "Research connection-pooling best practices" }
  ]
}
```

The tool always accepts one non-empty `tasks` array. One entry runs as a single invocation; multiple entries run in parallel. Legacy `{ "agent", "task", "cwd" }` calls are normalized before validation so stored sessions remain compatible.

Each subagent receives only its task and agent system prompt; it does not inherit the main conversation. Parallel execution defaults to four child processes.

## Batched repository queries

The explorer can use `repo_query` to run independent read-only repository operations in one call:

```json
{
  "operations": [
    { "id": "symbols", "kind": "grep", "pattern": "resolveSubagentAssignment", "path": ".pi/extensions", "glob": "*.ts", "context": 2 },
    { "id": "config", "kind": "read", "path": ".pi/extensions/tools-subagents/config.ts", "offset": 180, "limit": 100 },
    { "id": "agent-files", "kind": "files", "query": "agent" }
  ]
}
```

Supported kinds are `read`, `grep`, `find`, `ls`, `files`, `git_status`, and `git_diff`. A batch has 1-24 operations and runs at most six at a time. Results stay in input order, failed operations are reported beside successful ones, and identical operations within a batch share the first result.

`read` defaults to 200 lines and allows 1,000. `grep` defaults to 50 matches and allows 200, with at most 10 context lines. `find` defaults to 100 results and allows 500. `ls` defaults to 200 entries and allows 500. `files` defaults to 50 results and allows 200. Git operations use fixed status and diff modes and never include untracked file contents.

A `git_diff` operation can limit its output with `paths`:

```json
{
  "operations": [
    {
      "id": "scoped-diff",
      "kind": "git_diff",
      "mode": "uncommitted",
      "paths": ["src/auth", "tests/auth.test.ts"]
    }
  ]
}
```

`git_diff.paths` accepts 1-100 literal file or directory paths relative to the child working directory. It does not support globs or arbitrary Git pathspec syntax. Use path filtering as the follow-up when a complete diff exceeds the output limit.

Paths are resolved against the child working directory. Leading `@` is accepted, but lexical escapes and symlinks that resolve outside the directory are rejected. The tool is read-only, does not run shell commands or arbitrary Git arguments, and has no repository cache. Its complete result is capped at 50KB or 2,000 lines, with every operation header retained when output is truncated.

For investigations, batch two or more independent requests first. Use a later batch only to fill an evidence gap. Keep the direct tools for one-off follow-ups, and do not repeat unchanged searches or excerpts.

## Model, Thinking, and Context Configuration

The subagent model, thinking, and context configuration lives in the project-level `settings.json` under a top-level `subagents` key (alongside `compaction` and `uiModelSelector`):

```json
{
  "subagents": {
    "maxConcurrency": 4,
    "defaultModel": "main",
    "agentModels": {
      "worker": "anthropic/claude-sonnet-4-6",
      "researcher": "main"
    },
    "defaultThinkingLevel": "medium",
    "agentThinkingLevels": {
      "worker": "high"
    },
    "defaultContextWindow": 200000,
    "agentContextWindows": {
      "explorer": 131072
    }
  }
}
```

- `maxConcurrency` caps how many child processes run at once (default 4).
- `defaultModel` applies to every agent without an individual model override.
- `agentModels.<agent>` overrides `defaultModel` for that agent.
- `defaultThinkingLevel` applies when an agent has no individual thinking override. Omit it to let Pi choose its default.
- `agentThinkingLevels.<agent>` overrides the global thinking level for that agent.
- `defaultContextWindow` is the context window (tokens) for agents without an individual override. Omit it to use each model's own window.
- `agentContextWindows.<agent>` overrides the context window for one agent.
- Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; the UI only offers levels supported by the selected model.
- `main` means the main Pi session's active `provider/model` when the invocation is prepared, before it queues.
- Legacy `default` remains accepted as an alias for `main`.
- A specific model uses canonical `provider/model` syntax, such as `anthropic/claude-sonnet-4-6`.
- Existing `provider/model:thinking` values remain supported and are normalized into separate child `--model` and `--thinking` arguments at launch.
- Missing model configuration ultimately falls back to `main`.
- Empty or malformed settings are configuration errors rather than silent fallbacks.

Pi has no launch option for the context window, so the child loads `child-context-window.ts`, which replaces the model's window before the first prompt. The child then compacts at 80% of that window. A setting above the model's own window is capped at the model's window. As in the main session, a catalogue value of `128000` counts as undeclared and is treated as `256000`. The setting does not change the provider's real limit.

Unknown fields inside `subagents` are preserved by slash-command updates. Direct edits to `settings.json` are read on subsequent launches. On first run after upgrading, a legacy `config.json` next to `index.ts` is automatically migrated into the `subagents` key and then deleted.

### Resolution precedence

A launch selects its model in this order:

1. Explicit invocation override, such as a workflow's `ctx.agent({ model: ... })`
2. `agentModels[agentName]`
3. `defaultModel`
4. The agent Markdown frontmatter `model`
5. `main`

This precedence applies to ordinary tool calls, parallel calls, dynamically registered agents, and workflow launches through the shared subagent service.

Thinking is selected independently in this order:

1. An explicit workflow/invocation thinking override
2. Thinking suffix on an explicit invocation model
3. `agentThinkingLevels[agentName]`
4. Thinking suffix on the selected configured model (backward compatibility)
5. `defaultThinkingLevel`
6. Pi's default behavior

### Dynamic `main` behavior

The extension tracks the main model on session start and whenever `/model` changes it. It also checks the current tool context before an ordinary `subagent` call. Therefore, changing the main session model affects subsequently prepared invocations configured as `main`. Queued and running agents keep the concrete model selected during preparation.

Only model identity is inherited from `main`. Configure thinking separately in `/subagents`; the main session's current thinking level is not copied automatically.

## Slash Commands

```text
/subagents
/subagents status
/subagents runs
/subagents cancel <runId>
/subagents models
/subagents model
/subagents model all main
/subagents model all anthropic/claude-sonnet-4-6
/subagents model worker main
/subagents model worker anthropic/claude-sonnet-4-6
/subagents model worker inherit
/subagents thinking all high
/subagents thinking all default
/subagents thinking worker xhigh
/subagents thinking worker inherit
/subagents context all 200k
/subagents context all default
/subagents context worker 1m
/subagents context worker inherit
```

- `/subagents` opens the interactive configuration menu in TUI mode. The first menu shows **All subagents** plus every discovered subagent with its effective model, thinking level, and context window.
- Selecting a target opens the searchable model picker, followed by thinking-level and context-window pickers tailored to the selected model.
- Individual subagents offer model, thinking, and context **Inherit** choices. **All subagents** offers **Pi default** thinking and context, which remove explicit overrides.
- After applying the selections, the refreshed menu stays open so more subagents can be adjusted; press Escape to close it. In non-TUI modes, bare `/subagents` falls back to status output.
- `/subagents status` shows discovered agents, tools, missing tool extensions, missing mandatory runtime extensions, effective models, effective thinking levels, and context windows.
- `/subagents models` shows global and individual model/thinking/context settings plus every effective assignment.
- `/subagents model` opens the same interactive menu in TUI mode.
- `model all <model>` sets `defaultModel` and clears individual model overrides.
- `model <agent> <model>` creates or replaces one model override; `inherit` removes it.
- `thinking all <level>` sets `defaultThinkingLevel` and clears individual thinking overrides; `default` removes explicit thinking settings.
- `thinking <agent> <level>` creates or replaces one thinking override; `inherit` removes it.
- `context all <tokens>` sets `defaultContextWindow` and clears individual context overrides; `default` removes explicit context settings. Tokens accept `k` and `m` suffixes.
- `context <agent> <tokens>` creates or replaces one context override; `inherit` removes it.

Specific models entered through the command must be present in Pi's authenticated available-model catalogue. Invalid agents and unavailable models do not change the file. Successful changes update the `subagents` key in `settings.json` atomically through Pi's file-mutation queue and take effect without `/reload`.

## Child Pi Selection

Children are started with:

```text
--model <provider/model>
--thinking <level>        # only when explicitly configured
--extension child-context-window.ts --subagent-context-window <tokens>  # only when configured
```

`--model` selects the model used by that child. `--thinking` applies the configured thinking level; it is omitted for Pi-default behavior. Pi's separate `--models` option only scopes the catalogue used for model cycling; it does not select the child model.

Child processes use `--no-extensions`, explicitly load the shared `session-compaction` extension, and then load only the extensions required by the agent's declared tools. Before starting a process, child execution validates every requested custom-tool extension and the mandatory compaction extension. Unknown requested tools and missing extension paths reject the launch; child execution does not silently omit them or pass a known-dead path to Pi.

Background agents in a terminal session load more; see [Hidden terminals](#hidden-terminals).

This gives ephemeral children the same 80% compaction threshold and overflow recovery as the main session without enabling unrelated extension discovery. A provider that exists only in an extension not loaded by the child is still unavailable even if it appears in the main session.

## UI

`/subagents` opens a four-step configuration UI:

1. Choose **All subagents** or one subagent from a menu displaying each effective model, thinking level, and context window.
2. Search and select `main`, an authenticated/scoped `provider/model`, or (for one subagent) `inherit`.
3. Select a thinking level supported by that model, inherit the global setting, or use Pi's default behavior.
4. Select a context window up to the model's maximum, inherit the global setting, or use Pi's default. Use `/subagents context` for other sizes.

The default tool view shows agent status, resolved model, task preview, recent tools, duration, and tokens. Expand the tool result to see the complete task, output, errors, usage, and timing diagnostics. Completed runs split wall time into child startup, model/provider phases, tool execution, and unclassified time. `repo_query` time and query/operation counts appear as a labeled subset of tool time. Concurrent tool intervals count once, so the categories do not exceed total wall time.

Model/provider time includes provider queueing, network latency, and generation. It does not claim to measure hidden reasoning alone. A `~` marker means the child event stream was incomplete, usually after an abort, timeout, or process failure. Timing stays in structured tool details and the visual renderer; it is not appended to the subagent output sent to the main model. The resolved model is recorded before the child's first response event, so progress starts with the intended assignment visible.

## Registering Agents from Other Extensions

Other extensions can register and unregister agents at runtime through the shared service.

### 1. Define an agent

```markdown
---
name: my-agent
description: Does a specific thing
tools: ddg_search
model: main
---

You are an agent that does a specific thing...
```

Frontmatter fields:

- **name** (required): unique tool-facing agent name
- **description**: short status description
- **tools**: comma-separated built-in or mapped extension tools
- **model**: fallback assignment used only when central config does not specify a global or per-agent model

The Markdown body becomes the child system prompt.

### 2. Register through the shared service

```typescript
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getSubagentService } from "../_shared/subagent-service.ts";

const AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "agents");

function registerMyAgents(): void {
  const subagents = getSubagentService();
  if (!subagents) return;

  for (const entry of fs.readdirSync(AGENTS_DIR)) {
    if (!entry.endsWith(".md")) continue;
    const filePath = path.join(AGENTS_DIR, entry);
    const content = fs.readFileSync(filePath, "utf-8");
    const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
    if (!frontmatter.name) continue;

    const tools = (frontmatter.tools || "")
      .split(",")
      .map((tool) => tool.trim())
      .filter(Boolean);

    try {
      subagents.registerAgent({
        name: frontmatter.name,
        description: frontmatter.description || "",
        tools,
        model: frontmatter.model || "main",
        systemPrompt: body,
        filePath,
      });
    } catch {
      // Already registered.
    }
  }
}
```

The central `agentModels` map resolves dynamically registered agents by name exactly like bundled agents.

### 3. Map custom tools

Custom child tools must be mapped in the private `CUSTOM_TOOL_EXTENSIONS` map in `child-execution.ts`:

```typescript
const CUSTOM_TOOL_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["ddg_search", path.join(EXT_BASE, "tools-web-search", "index.ts")],
  ["ddg_fetch", path.join(EXT_BASE, "tools-web-fetch", "index.ts")],
  ["safe_bash", path.join(TOOLS_DIR, "safe-bash.ts")],
  ["repo_query", path.join(TOOLS_DIR, "repo-query.ts")],
]);
```

Built-in tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) need no mapping.

## Structure

```text
tools-subagents/
├── index.ts                 # Extension composition and Pi adaptation
├── agent-registry.ts        # Agent discovery, registration, and lookup
├── config.ts                # Configuration storage, validation, and launch resolution
├── launch-preparation.ts    # Agent validation and resolved child requests
├── child-execution.ts       # Child tool admission, launch arguments, process lifetime, observation, abort, and cleanup
├── agent-terminal.ts        # One agent as a full Pi in a hidden terminal: bytes, messages, and exit
├── pty-host.py              # Provides the hidden terminal
├── terminal-bridge.ts       # Child-only extension: events, prompts, and the shared menu
├── terminal-switch.ts       # Hands the user's terminal between main and agents
├── agent-ui.ts              # Wires the list, terminals, and transcript view to the main session
├── agent-menu.ts            # Places the list under the footer and gives it the keyboard
├── agent-list.ts            # The list itself
├── agent-chat.ts            # Transcript view for agents without a terminal
├── child-context-window.ts # Child-only extension that applies the configured context window
├── child-event-ingestion.ts # Stdout framing, event state, usage, timing input, and terminal results
├── subagent-execution.ts    # Prepared execution, ordered results, and task-state snapshots
├── execution-scheduler.ts   # Shared FIFO child-process budget
├── session-execution.ts     # Session/branch ownership, admission, delivery, status, and shared registration
├── subagent-runs.ts         # Retained records, waiting, per-run cancellation, and bounded disposal
├── run-tools.ts             # Status, wait, and cancel tool adapters using restricted controls
├── progress-renderer.ts     # Tool call and progress presentation
├── model-commands.ts        # /subagents command and interactive configuration
├── formatting.ts            # Token, duration, preview, and width formatting
├── test-harness.ts          # Shared focused-test adapters
├── agents/                  # Bundled agent definitions
├── repo-query.ts            # Validation, concurrency, safety, and formatting
└── tools/
    ├── repo-query.ts        # Pi tool adapter
    └── safe-bash.ts         # Restricted child bash extension
```

## Background runs

In TUI and RPC modes, `subagent` now returns background run handles by default.
Each task gets its own `runId`. Continue unrelated work after admission. Pi sends
one best-effort model-visible `subagent-completion` follow-up per terminal run and
starts a turn when the parent is idle. Delivery failures do not discard results
or retry the report. The main agent cannot message a child after launch; the user
can, as described in [Talking to subagents](#talking-to-subagents).

Give each task a short `description`. It labels the agent in the list and never
reaches the child. Without one, the label comes from the task's objective.

```json
{"tasks":[{"agent":"explorer","description":"Find parser entry points","task":"Objective: inspect the parser. Scope: src/parser. Allowed actions: read/search. Forbidden actions: edits. Required output: findings with paths. Stop conditions: identify the parser entry points."}]}
```

Set `"background": false` to await final results directly. Print and JSON modes
default to foreground and reject explicit background requests.

Control tools:

- `subagent_status`: optional `runId`. Without it, list summaries without output
  bodies. With it, retrieve progress, final output, usage, and timing diagnostics.
- `subagent_wait`: `runIds`, optional integer `timeoutMs` from 0 to 300000,
  default 30000. Zero polls current snapshots. Timeout and abort leave children
  running. Results follow the requested ID order.
- `subagent_cancel`: `runIds`. Cancellation affects only those runs. Queued runs
  do not spawn; running processes receive SIGTERM, then SIGKILL after three seconds.

`runIds` must contain 1–32 unique available IDs. All IDs are validated before any
wait or cancellation. Aggregated output is limited to 50KB or 2,000 lines; use
individual status retrieval for omitted output. `/subagents runs` lists handles
and `/subagents cancel <runId>` cancels without another model turn.

At most 32 tasks can be submitted at once, with at most 64 unfinished background
runs. The latest 100 terminal results remain available. Handles belong to the
current runtime and branch. Reload, shutdown, session replacement, and tree
navigation cancel unfinished runs and do not reconnect children. Historical
reports remain in the transcript. Compaction and ordinary turn completion do
not cancel runs.

Background work, foreground tools, and workflows using the registered facade
share one execution instance's configured `maxConcurrency` process budget,
default four. A service batch's explicit limit can lower but not raise that
budget. Direct exported helpers use a separate compatibility instance, not a
global process budget. FIFO applies when requests reach the aggregate scheduler;
locally queued batch siblings enter it only when a local slot opens. Prepared
launches retain resolved models, thinking levels, working directories, and
cache-affinity IDs while queued.

Plan Mode entry awaits background cleanup and refuses entry if cleanup fails.
It permits only agents whose complete tool lists contain known read-only tools.
`default`, mutating tools, and unknown custom capabilities are blocked in both
execution modes. `worker` and `judge` remain workflow-only.

### Talking to subagents

The terminal lists background agents beneath the footer, one line each, with
elapsed time and tokens (input plus output, without cached input). When
`ui-footer` is disabled the list sits under the editor instead. Foreground
agents are not listed.

- Click an agent to open it (fullscreen mode only, `tuiMode: "fullscreen"`).
- `↓` in an empty prompt moves into the list. `↑`/`↓` select, `Enter` opens an
  agent, `x` stops a working agent or removes a finished one, `Esc` goes back.
- An open agent is a full Pi with the screen extensions, so image paste, `↑`
  history and Pi's own keys work as they do in main. The list stays at the
  bottom, with `●` marking the agent on screen.
- To switch, click another agent, press `Shift+Tab`, or use `↓` and `Enter`. To go
  back, choose `main`, or press `Ctrl+D` (or `Ctrl+C` twice) in an empty prompt.
  `/quit` ends the agent's process, and its run fails if it had not finished.
- `Esc` interrupts the agent. You can then redirect it, and the run continues. If
  you leave without doing so, the run ends as failed.
- `/report` sends the agent's latest reply to the main agent.
- "needs your answer" beside an agent, or beside `main`, means a dialog is open there.
- Your next prompt to the main agent folds finished agents into one line. `↓`
  still reaches them.

A message to a working agent is read after its current tool calls. The run's
report then tells the main agent how many messages you sent. A message to a
finished agent reopens its saved session. That reply stays out of the main
conversation until you run `/report`, and the run's recorded status and result
do not change. Replies do not count against `maxConcurrency`, so you never wait
for a slot. Plan Mode refuses messages to agents that are not read-only.

#### Hidden terminals

In a terminal session, each background agent runs as a full Pi in its own hidden
terminal. Opening one stops main's screen and connects yours to the agent's, so
nothing is interrupted on either side. `pty-host.py` provides the terminal with
Python's standard library, so this needs `python3` and does not work on Windows.
`terminal-bridge.ts` runs inside the agent, reports its events, and draws the
shared menu.

These agents load `policy-permissions` and the screen extensions named in
`TERMINAL_EXTENSIONS` (`child-execution.ts`), skipping any that `/features` has
disabled. `ui-notification` is left out. A folder with no saved trust decision is
treated as untrusted, because nobody can see the question.

Each agent uses about 150 MB. One you never open exits when it finishes. The four
finished agents you viewed most recently stay running, so switching to them is
instant. Others reopen from their saved session in about a second.

A queued agent has no terminal yet, so it opens as a plain transcript until it
starts. The same transcript view is used wherever hidden terminals are
unavailable. There, `Tab` switches agents, `Esc` goes back, `Ctrl+X` stops the
current work, and `Ctrl+S` reports the latest reply.

#### RPC children

Without a hidden terminal, background children run in RPC mode, which does not
exit by itself. `rpc-child.ts` ends the work once the agent has settled and every message is accounted for, then
closes stdin. A child that has not exited five seconds later is terminated, and
the run still counts as completed. Each run saves its session in its own temporary
directory, removed when the run is evicted or the Pi session or branch ends.
Foreground and workflow children remain one-shot, without a saved session.

### Session ownership and cleanup

`session-execution.ts` owns background admission, retained-registry replacement,
completion eligibility, status refreshes, and the identity-safe shared facade.
The Pi adapter supplies lifecycle events and concrete UI/message effects.
Configuration and Profile selection stay in the Profile adapter; Plan capability
policy stays in Plan Mode lifecycle.

The shared facade is available during extension loading for sibling agent
registration and awaited execution. Background submission rejects until Session
preparation succeeds. Listing before readiness returns no runs; operations that
require a run report no active Session. During retirement or after shutdown,
controls reject closed admission rather than retrieving another branch's runs.
`/subagents cancel` uses these same errors, including unavailable IDs when the
active registry has never admitted a run.

Branch callbacks revoke the old owner before awaiting its existing six-second
registry drain. Replacement work cannot enter until cleanup succeeds. A failed
retirement keeps admission closed; an explicit later start/branch can retry it
before shutdown. Shutdown is terminal and repeated calls join the same operation.
Eligible shutdown cancellation reports use `triggerTurn: false`. Plan cancellation
instead temporarily gates admission, retains records and ordinary reporting,
and releases its gate without undoing a concurrent retirement.

SDK embedders must emit shutdown while contexts remain valid, then dispose:

```ts
await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
```

`session.dispose()` alone does not run extension shutdown handlers. Subscribe to
the runner's error listener: event emission reports handler failures rather than
rejecting. The registry's six-second drain does not bound Profile initialization
or other adapters' cleanup, and does not prove every OS process has terminated.

The host commits a destination branch before dispatching `session_tree` and can
await earlier handlers first. Ownership revocation protects effects after this
extension receives its branch callback, not that earlier host-wide interval.
Tests use the repository-pinned SDK 0.87.0; the installed CLI 1.0.0 and an
interactive terminal smoke test are separate verification targets.

POSIX children use isolated process groups for descendant cancellation. Windows
termination is best effort and does not provide POSIX group guarantees. Child
usage remains in results and diagnostics; this change does not add parent-session
aggregate billing accounting.
