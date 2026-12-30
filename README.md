# Pi-Config

Shared configuration for [pi](https://github.com/earendil-works/pi) — the coding agent. This repo holds one `.pi` directory containing extensions (custom tools, UI extensions, workflows) and settings, which other projects link to so they all share the same setup.

## Setup

Install the dependencies used by the extensions:

```bash
cd .pi
pnpm install
```

Verify everything works with:

```bash
pnpm typecheck
pnpm test
```

## Pi-Config updates

`config-repo-update` fetches this repository's `origin` once on interactive or RPC startup, even when Pi is opened in another linked project. If the current Pi-Config branch is behind its origin upstream, it asks before applying a fast-forward update. Run `/update-repo` to check again. Up-to-date startup checks are quiet, and the extension never invokes the agent or adds conversation messages.

Updates require a clean checkout, no unfinished Git operation, and no local commits diverging from origin. The extension never stashes, rebases, resets, or creates a merge commit. It rechecks the branch, commits, remote URL, and worktree after confirmation, then fast-forwards to the exact fetched commit you approved. A branch without an upstream uses its same-named origin branch. Detached HEADs and branches tracking other remotes are skipped. Git network operations have a 30-second timeout.

After an update, run `/reload` to load changed Pi resources. Dependency changes may also require `pnpm install` in `.pi`. Automatic checks are skipped on reload, session switches, and print/JSON runs. Disable the extension with `/features disable config-repo-update` if you do not want startup fetches.

## Saved prompts

The `config-prompts` extension loads Markdown files from `.pi/extensions/config-prompts/prompts/` and registers each one as `/prompt:<name>`. A file named `name.md` becomes `/prompt:name`; optional YAML `description` frontmatter supplies its autocomplete description. Submit the command to send its prompt to the agent.

This repository includes:

- `/prompt:explore` explores option 1 from the current conversation and asks the agent to write a finalized, detailed implementation plan to the repository-root `plan.md`.
- `/prompt:evaluate-plan` checks the repository-root `plan.md` against the code, fixes defects and unnecessary architectural complexity, and reports its verification and edits.

Run `/reload` after adding or editing a prompt. Projects linked to this repository's `.pi` directory share these prompts. Prompt filenames may contain lowercase letters, numbers, underscores, and hyphens, and must start with a letter or number. Choose names that do not collide with other `/prompt:` commands.

## Codex credential slots

The `provider-codex` extension adds named slots for OpenAI Codex OAuth credentials while leaving Pi's canonical `openai-codex` provider unchanged. The active slot is shared by every Pi process that uses the same agent directory.

To sign in to a second account:

```text
/codex new work
/login openai-codex
/codex use default
```

`/codex new work` saves the current credential in `default`, creates an empty `work` slot, and makes it active. Run Pi's normal `/login openai-codex` while that slot is active. The next switch saves that login in `work`.

Commands:

- `/codex` opens the slot picker.
- `/codex list` shows active, saved, and empty slots.
- `/codex use <name>` switches to a saved or empty slot.
- `/codex new <name>` creates and activates an empty slot.
- `/codex remove <name>` removes an inactive slot. Removing a saved credential asks for confirmation.

Credentials live in `~/.pi/agent/auth.json`, or in `$PI_CODING_AGENT_DIR/auth.json` when that variable is set. The active OAuth credential remains under `openai-codex`; inactive credentials use extension-owned IDs and the slot state contains only names and IDs. The file is written with mode `0600`. Back it up before using the extension because it contains refresh tokens, and remember that a slot switch changes the credential seen by all Pi processes sharing that agent directory.

The `provider-usage` extension's `/usage codex` command queries every saved Pi Codex slot without switching the active slot. It uses Pi's native OAuth refresh machinery, coalesces duplicate accounts, and renders empty or failed slots separately with safe messages. See `.pi/extensions/provider-usage/README.md` for the usage commands and cache behavior.

## Setting up other projects

Run the setup script and enter the path to each project you want to link:

- macOS/Linux: `./scripts/setup-projects.sh`
- Windows: `.\scripts\setup-projects.ps1`

This links the project's `.pi` directory to this repo's `.pi`, so it picks up the shared configuration.

## Local provider request analysis

Run `/analysis` with no arguments to start capture. The command prints a secret localhost URL. Open it to inspect requests completed after activation, Pi's finalized assistant messages, and normalized provider-reported token and cost fields. Capture works with providers that use Pi's standard request hooks, including Ollama, Ollama Cloud, GitHub Copilot, and OpenRouter. A custom `streamSimple` implementation that skips those hooks cannot be observed. The extension starts no server and retains no payloads until you run the command. Once started, the same URL and in-memory capture survive `/reload`, `/compact`, `/clear`, and other session switches in the same Pi process. Exiting Pi revokes the URL and erases the capture.

The dashboard organizes known payloads as OpenAI Completions, OpenAI Responses, or Anthropic Messages according to the model's API. It shows an unknown API as one generic section containing the complete payload. The page contains complete prompts, tool schemas, tool inputs, results, reasoning state, and raw JSON. Treat its URL as a credential and do not share dashboard contents without checking them for secrets. Pi's provider hook exposes the complete pre-transport logical payload, not headers or later transport transformations.

Usage totals come from Pi's finalized normalized provider usage. For known prefix-cache payload families, section-level cache placement is an estimate based on the aggregate cache count and payload order. Hidden wrappers, tokenizer differences, and cache-boundary rounding prevent exact attribution to individual sections. Unknown API payloads still show usage totals but do not get section-level cache placement.

Capture remains observation-only and never truncates a record. It keeps each distinct piece of a payload (a tool, the system prompt, a message) once in memory, so a long session costs about as much as its longest request rather than the sum of all of them. Records are capped at 500 requests and 256 MB in total; past either limit the oldest requests are dropped and capture continues. A single request over 64 MB is skipped with a notice. The page polls only for changed rows and stops polling while its tab is hidden. The dashboard listens only on localhost and requires the capability token in the generated URL.

## Reasoning-effort prompt-cache diagnostic

Run `/cache-effort-test` to test whether changing reasoning effort preserves OpenAI prompt-cache reuse. The interactive command selects an authenticated OpenAI provider, model, two distinct effort levels, and a run size before showing the exact number of provider calls and asking for confirmation.

The extension makes no provider calls on startup and does not register a tool or modify the active system prompt, tool list, model, or conversation context. Confirmed runs use isolated child Pi RPC sessions with synthetic prompts. OpenAI server caching is measured over SSE; `openai-codex` runs also distinguish Pi's WebSocket continuation cache under `auto`. Results are stored as plain custom session entries, which Pi displays in the transcript but excludes from LLM context.

The balanced run is recommended. It counterbalances `A → A → B → B` and `B → B → A → A`; Codex uses 16 calls because it tests both SSE and `auto`, while direct OpenAI uses 8. Calls may consume subscription quota or incur API charges.

## GitHub repository explorer skill

The `github-repo-explorer` project skill acquires public `github.com` repositories as immutable source snapshots under `.pi/repos/`. Load it with `/skill:github-repo-explorer` or let it activate for remote source research. It uses the bundled helper through Pi's built-in `bash` tool; it does not register custom tools or a `/repos` command.

The helper accepts `owner/repo` or a GitHub HTTPS URL plus an optional branch, tag, full ref, or 40-character commit. Snapshots persist across Pi sessions. The skill provides commands for acquiring, listing, and explicitly removing snapshots; completed snapshots are never removed automatically.

V1 supports public GitHub repositories only. It does not accept credentials, other hosts, SSH or local Git URLs, submodule contents, Git LFS downloads, or full history. Acquisition uses a depth-one fetch, checks tree and disk limits before publication, converts symlinks to regular files containing their targets, removes `.git`, strips executable bits, and marks source files read-only. Repository files remain untrusted data. Do not run their code, builds, tests, package managers, or scripts unless the user separately requests that execution.

When `policy-permissions` is enabled, acquisition is classified as network access, removal as a mutation, and listing remains read-only.

## Experimental advisor

The opt-in `tools-advisor` extension lets the executor consult one stronger, read-only model without giving that model tools or edit access.

- `/advisor` opens a TUI picker for the model and thinking level.
- `/advisor on` reuses the saved selection, or opens the picker when no model is configured.
- `/advisor off` disables consultations while retaining the selected model and thinking level.

Enabling advisor adds the `advisor` tool without rewriting the executor's system prompt. Each consultation makes a separate model request with an empty tool list. It receives a bounded copy of the effective conversation, including recent tool calls and results. When the selected model has a smaller context window, the oldest copied context is omitted first. Advice is experimental and remains disabled until configured in the `advisor` namespace of the active settings profile.

## Collapsed tool rows

The `ui-tool-groups` extension shows each run of consecutive tool calls as one line, for example `Read 2 files, ran 1 shell command`. Click the line to show the tools the way pi normally draws them, and click it again to collapse them. `Ctrl+O` still expands all tool output. While a tool runs, the line uses the present tense (`Running 1 shell command…`), and failed tools are counted at the end (`· 1 failed`).

A run ends wherever pi draws something else between tool rows: assistant text or thinking, a user message, a summary, a displayed custom message, or a Command Review card. With thinking visible, most steps of a thinking model therefore get their own line. `ask_user`, `todo`, `subagent`, `subagent_status` and `subagent_wait` keep their normal rows. Clicking needs fullscreen mode (`tuiMode: "fullscreen"`); in regular mode only `Ctrl+O` works. HTML export from `/export` shows every tool in full.

## Thinking previews

With thinking hidden (`Ctrl+T`), pi normally shows every collapsed thinking block as `Thinking...`. The `ui-thinking-preview` extension shows the first sentence of each block there instead, or its bold title when it starts with one. Click the row, or press `Ctrl+T`, to see the full text. For Claude and OpenAI models the full text is the provider's thinking summary, because the raw reasoning never reaches pi; for local models it is the raw thinking. The preview is cut from that text, so it costs nothing extra.

Pi lets extensions set only one label for all collapsed blocks, so the extension wraps pi's assistant message component to set each row's text. If a pi update changes that component, the rows go back to `Thinking...`. Clicking needs fullscreen mode.

## Compaction before the prompt cache expires

When a session sits idle, `session-compaction` checks just before the prompt cache expires whether compacting now would make your next message cheaper. Compacting while the cache is warm costs a cached read of the context plus the summary. Without it, the next message rewrites the whole context to the cache at the full cache-write price. It compacts when `0.5 × saving − cost` is at least $0.05, where 0.5 is the assumed chance that you come back to the session. In practice that means contexts of a few hundred thousand tokens, not small ones.

Pi's own idle cache warming runs first, so this happens only when the cache would really expire: after pi stops refreshing it or after its 30-minute idle limit. It waits while the agent runs, messages are queued, or a dialog is open. A notice shows the expected saving and the actual cost. If a compaction turns out not to have read the cache, the feature turns itself off for the rest of the session.

To turn it off, set `"sessionCompaction": { "expiryCompaction": false }` in `.pi/settings.json`.

## Footer cache countdown

The footer starts a countdown after Pi records a prompt cache read or write for the current model. When OpenAI or legacy Codex does not declare a lifetime, `~` marks the countdown as an estimate. It uses 30 minutes for OpenAI Responses models with explicit cache support and a conservative 5 minutes for older OpenAI Responses models and legacy Codex. The estimate affects only the display, not caching or automatic compaction.

## One-hour prompt cache for the main agent

Anthropic keeps a prompt cache for 5 minutes unless a request asks for 1 hour. Pi's only switch for this, `PI_CACHE_RETENTION=long`, changes every request in the process. The `session-long-cache` extension asks for 1 hour on the main agent's Anthropic requests only. Subagents, the Guardian and the advisor keep 5 minutes.

With it on:

- The footer counts down from 60 minutes, and pre-expiry compaction runs shortly before the hour is up.
- Pi's idle cache warming stops for those models, since its refreshes are timed for the 5-minute cache.
- Cache writes on the main agent cost 2× the input price instead of 1.25×. Reads cost the same. A break of more than 5 minutes no longer means writing the whole conversation to the cache again.
- The first request after turning it on writes the whole conversation to the 1-hour cache once.

It also applies to `pi -p` runs that load your extensions. OpenAI and other providers are left alone. Turn it off with `/features`.

## Settings profiles

Complete project settings profiles live at `.pi/profiles/<name>.json`. A profile is a full settings document: switching profiles replaces `.pi/settings.json` rather than merging keys from multiple files.

Use:

- `/profile` to choose a profile interactively. Press `e` on a profile to edit its models.
- `/profile <name>` to switch directly.

The `e` page lists every model the profile stores: Main, Plan, Subagents, Advisor, and Guardian. Choosing a row opens the same picker as `/model`, `/subagents`, `/advisor`, or `/guardian`, and saves the result to that profile's file. Editing the Advisor model does not turn it on or off; use `/advisor on|off` for that. Edits to the profile the session is using take effect when you close the page: Pi reloads once, applies the new Main or Plan model, and keeps the conversation. Editing another profile only changes its file. A row appears only when the extension that owns it is enabled.

To create a profile, copy an existing file in `.pi/profiles`, rename the copy, and edit its settings. Edit the active profile through `.pi/settings.json`; changes made there—including changes from `/model`, `/subagents`, and `/settings`—are automatically written back to the active profile. Inactive profile files may be edited directly.

The active profile is recorded as `profile` in `.pi/pi-config.json` (see `.pi/docs/pi-config.md`); `/profile` writes it, and it is honored whether or not the project is trusted.

Projects that record no profile use the global default profile, stored as `profile` in `~/.pi/agent/pi-config.json`. That file stays on the machine; it isn't in the repo and `scripts/link-global.sh` doesn't link it. The first `/profile` switch or new profile on a machine sets it. After that, switching to a different profile asks whether to replace the global default. Deleting the profile that is the global default clears it.

Switching writes back the outgoing settings, replaces the complete active document, applies the new profile's saved model selection for the current mode (`uiModelSelector.profiles.normal` or `.plan`) to the current session, and reloads Pi's resources while retaining the current conversation. A plain `/reload` without a profile switch still preserves the session model.

Plan Mode reads its model from `uiModelSelector.profiles.plan` in the active `.pi/settings.json`. Model or thinking-level changes made while Plan Mode is active are saved back to that project setting; no separate global Plan Mode profile is used.

Subagents run in the background by default in TUI/RPC and deliver their final
results as follow-up messages. Use `background: false` for awaited execution,
`subagent_status`, `subagent_wait`, and `subagent_cancel` for run control, or
`/subagents runs` and `/subagents cancel <runId>` from the terminal. Print/JSON
remain foreground-only. The terminal lists background agents beneath the footer:
click one to open it as a full Pi, or press `↓` in an empty prompt, then `Enter`.
Handles expire on runtime or branch replacement. See
[the subagent guide](.pi/extensions/tools-subagents/README.md#background-runs)
for limits, cancellation, and Plan Mode restrictions.

Use `bash` when the next step needs a command's result. Use `monitor_start`
only when useful independent work can overlap, or the user requests ongoing
observation. The monitor tools are deferred, so they cost no schema tokens per
request: codemode scripts call `tools.monitor_start(...)` and look them up with
`api("monitor")`. Command monitors report once on exit or expiry, not on intermediate
alerts. Log watches require `done`, a `pid`, or explicit `continuous: true`.
They stop on the first failure or success match by default. Continuous mode
keeps watching after alerts and is only for user-requested ongoing monitoring;
it still ends on `done`, PID exit, or expiry. Progress stays in the UI.
Successful reports are compact; `monitor_status` retrieves retained output.
Collect required results and stop unnecessary watches before the final answer.
Stopping a command monitor kills its command; stopping a log watch leaves its
writer alone and suppresses queued alerts.

Monitor and subagent notifications share a pending queue while the agent is busy.
At settlement, all pending notifications are delivered in one message, preserving
source, run ID, timestamp, content, and arrival order. The agent sees the whole
batch before responding. Idle arrivals wake the agent immediately; delivery does
not wait for other jobs or use a batching timer. Explicitly reading a finished
monitor through `monitor_status` or `monitor_stop` acknowledges its pending
completion, but not earlier alerts from a completed continuous watch. Pending updates belong to the current runtime and branch.
