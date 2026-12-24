# Glossary

Names for the moving parts in this repo, so code, tests, and design notes use
the same words. Each entry says what the thing is and where it lives. The code
lives in `.pi/extensions/`. Shared code is in `_shared/`, and each extension has
its own directory.

Keep entries short. If a definition needs more than a few sentences, the detail
belongs in a code comment or the extension's README.

## Session and usage

- **Session entry.** One saved record in a session (`message`, `model_change`,
  `custom`, `compaction`, and so on). `id` and `parentId` link entries into the
  branch tree.
- **Usage classifier.** `classifySessionEntries` in `_shared/usage.ts`. It is
  the one place that decides which mode each token count belongs to.
  `ui-context` and `telemetry-usage` both use it.
- **Classified usage entry.** One usage record from the classifier: id, mode,
  model, input, output, cache read, cache write, cost, and turns.
- **Mode.** The bucket a usage record falls into: `main`, `plan`, `subagent`,
  `advisor`, or `guardian`. Each record has exactly one mode.
- **Usage snapshot.** Usage for one session (`collectUsageSnapshot`), as a total
  and broken down by model.
- **Accumulator.** Code that adds up classified entries into totals. It never
  decides which mode a record belongs to. That is the classifier's job.
- **Usage table.** The bordered tables `ui-context/usage-tables.ts` draws in
  the terminal.
- **Tool-output retention module.** The core of `provider-headroom`. It shrinks
  large tool outputs (logs, JSON, search results) before the model sees them,
  drops exact duplicates of earlier outputs, and keeps the originals so the
  model can fetch them back. The session file keeps the real messages. Older
  outputs are only shrunk in what gets sent to the provider.
- **CCR entry.** A saved original tool output, looked up by hash, so the model
  can retrieve the full text after it was shrunk.
- **Historical projection.** The shrunk copy of older messages that gets sent to
  the provider. It never changes the session file. Normal requests and custom
  compaction use the same projection.
- **Custom compaction.** This repo's replacement for pi's summarizer request. It
  is cache-aware and applies tool-output shrinking before summarizing.
- **Pre-expiry compaction.** `session-compaction/expiry-compaction.ts`. When an
  idle session's prompt cache is about to expire, it compacts the conversation
  if that is likely cheaper than paying for a full cache write on your next
  message. Turn it off with `sessionCompaction.expiryCompaction: false`.
- **Main-agent long cache.** `session-long-cache`. Gives the main agent's
  Anthropic requests a 1-hour prompt cache instead of 5 minutes and turns off
  pi's cache warming for those models. Subagents and the Guardian don't load
  it, so they stay on 5 minutes.
- **Prompt cache helpers.** `_shared/prompt-cache.ts`. Work out the main
  agent's cache lifetime and when the cache expires. The footer countdown,
  pre-expiry compaction, and custom compaction all use them.

## Thinking rows

- **Thinking run.** Consecutive thinking blocks in one assistant message, which
  pi draws as one row. Runs that are all empty are skipped.
- **Thinking preview.** The text on a collapsed thinking row: the newest
  block's title, or its first sentence, cut at 160 characters. Lives in
  `ui-thinking-preview`. If its rows don't match pi's, it leaves pi's label
  alone.

## Tool rows

- **Tool run.** Consecutive tool calls with nothing visible between them
  (`ui-tool-groups/groups.ts`). Assistant text, thinking, user messages, and
  some custom entries end a run.
- **Collapsed tool rows.** `ui-tool-groups` folds a closed tool run into one
  summary line. Opening it (click the header or use pi's expand-all) shows
  every call.

## Editor

- **Editor slot module.** `_shared/editor-slot.ts`. Pi has one editor slot, and
  several extensions want to change it. This module decides which one wins
  (highest priority, then most recent) and removes each extension's changes
  when its session ends. `ui-model-selector`, `ui-message-history`, and
  `ui-steer-input` use it.

## Status line

- **Status-line registry.** `_shared/status-registry.ts`. Extensions register
  their status ids here with a style, sort order, and position (left, right, or
  the stats row). `ui-footer` reads the registry to draw them. An id nobody
  registered is drawn muted, at the end. The registry lives on `globalThis`
  because each extension gets its own copy of shared modules.
- **Profile model slot registry.** `_shared/profile-model-slots.ts`. Each
  extension that stores a model in a profile registers a slot: Main and Plan
  (`ui-model-selector`), Subagents, Advisor, and Guardian. The `/profile`
  editor lists these slots.

## Telemetry dashboards

- **Usage dashboard.** `/global-usage`. Reads all session files and shows
  usage in the browser.
- **Analysis dashboard.** `/analysis`. Records provider requests and responses
  so you can inspect them in the browser.
- **Analysis capture module.** Stores the analysis records and works out what
  each request and response contains. Starting the dashboard and listening to
  pi events happen elsewhere.
- **Analysis activities.** What the analysis dashboard labels in a request
  (user input, tool results) and in a response (thinking, text, tool calls).
  Running a tool locally isn't its own activity. The tool result shows it.
- **Analysis observation adapter.** Listens to pi events and turns them into
  analysis records, for both the main agent and compaction.
- **Child observation module.** `_shared/child-observation/`. Forwards
  analysis events from child pi processes (subagents) to the parent. It is
  best effort. If forwarding fails, the child's work still succeeds.
- **Persistent dashboard runtime.** `_shared/dashboard-runtime.ts`. Starts and
  stops the local web server both dashboards use, and keeps it alive across
  `/reload`. A reload replaces the page and API it serves. Code that collects
  and stores the data stays as it was until Pi restarts.
- **Dashboard request lifecycle.** `_shared/dashboard-request-lifecycle.ts`.
  Browser-side code both dashboards use to make authenticated requests, cancel
  stale ones, and report errors.
- **Dashboard selection memory.** Remembers which row you selected in each
  dashboard view. If that row disappears, it falls back to the first row.
- **Dashboard list/detail workspace.** Browser-side code for a list beside a
  detail pane. It keeps the selection, redraws the list, and ignores detail
  responses that arrive after you selected a different row.
- **Dashboard client shell.** `_shared/dashboard-client.ts`. The shared
  browser code both dashboards load first: login token check, tabs, selection
  memory, list/detail workspace, styles, and number formatting.

## Subscriptions and quotas

- **Subscription probe.** `provider-usage/src/probe.ts`. Fetches a
  subscription's remaining quota, with a timeout and a size limit, and caches
  the result for 15 minutes. The result is `ok`, `auth-required`,
  `unavailable`, or `contract-unknown`.
- **Provider probe adapter.** The provider-specific half of a probe (Codex,
  Ollama). To support a new provider, write an adapter. Don't copy the probe.
- **Codex slot usage client.** `provider-usage/src/codex-slots.ts`. Checks
  quota for every saved Codex account without switching the active one, and
  asks only once per account.

## Codex authentication

- **Codex credential slot.** One named Codex account saved by `provider-codex`.
  The active slot's login is the one pi uses.
- **Logical slot auth callback.** `CodexCredentialSlotStore.withRequestAuth()`.
  Gives a caller temporary request headers for one slot without exposing or
  storing the credential.

## Settings and profiles

- **Settings document.** `.pi/settings.json` and the read and write helpers in
  `_shared/settings-document.ts`.
- **Per-project document.** `.pi/pi-config.json`, read and written by
  `_shared/pi-config.ts`. Untrusted projects are treated as having an empty
  file, except for the `profile` key. Two pi processes writing it at the same
  time isn't supported.
- **Global document.** `~/.pi/agent/pi-config.json`. Machine-local, not in
  the repo and not linked by `link-global.sh`. Only its `profile` key is used.
- **Global default profile.** The `profile` in the global document. Sessions
  in projects with no `profile` of their own use it. `/profile` sets it when
  none is set and asks before replacing a different one. Not to be confused
  with the profile named `default`, the fallback after a delete.
- **Profile.** A full settings file in `.pi/profiles/<name>.json`. Switching
  profiles replaces the active settings. The active profile's name is stored
  under `profile` in the per-project document.
- **Profile transition lifecycle.** The code in `config-profiles/` that
  switches, creates, or deletes the active profile, applies its model, and
  reloads pi.
- **Session profile binding.** `_shared/session-profile-binding.ts`. Decides at
  session start which profile the session uses and tells every extension that
  depends on it which settings file to read.
- **Session profile transfer.** When a new session replaces the current one, it
  keeps the current profile. Cancelling leaves the old session and profile as
  they were.

## Plan mode

- **Plan Mode lifecycle.** The core of `plan-mode`. Turns plan mode on and
  off, switches to the plan profile and back, limits the available tools, and
  tracks the proposed plan and its review.
- **Plan profile transition.** `plan-mode/plan-profile-transition.ts`.
  Switches to a profile and saves it. If saving fails after the switch, it
  switches back to the previous profile and reports both errors.
- **Plan selection transition.** A flag that is set while plan mode is changing
  models, so those changes aren't mistaken for the user picking a model.
- **Plan Review host.** The small set of operations the plan review screen can
  call, instead of having access to all of plan mode.
- **Plan session currency.** `plan-currency.ts`. Tracks which session and branch
  plan mode currently belongs to. Async work checks it and stops if the user
  has since switched session or branch.
- **Plan guarded effect.** A series of steps that stops quietly if plan mode's
  session or branch changes partway through. Errors from the steps themselves
  still reach the caller.
- **Pending-mode queue.** `plan-pending-mode.ts`. Holds a plan-mode switch or
  `/plan` task requested while the agent is busy and runs it when the agent
  finishes. Switching session or branch cancels it.

## Models

- **Model reference.** A way to name a model: `provider/model`, a bare model
  id, or `provider/model:thinking`. `_shared/model-reference.ts` parses these
  and looks them up in the model list.
- **Model-selection lifecycle.** The core of `ui-model-selector`. Applies the
  session's model at startup and when you pick one, saves it to the profile,
  and decides whether a smaller context window needs compaction.
- **Model-selection persistence.** Saves one mode's model choice to the
  profile's settings file without touching anything else in it.
- **Model-selection runtime.** `_shared/model-selection-runtime.ts`. Turns a
  saved model choice into the model pi actually uses. It resolves `main` and
  `default`, keeps the thinking level when the model changes, and uses the
  stored context window as is.

## Extension toggles

- **Extension toggle.** Turning extensions on or off with `/features`. The new
  set must meet every enabled extension's requirements and conflicts.
- **Extension dependency rules.** `config-feature-flag/catalog.ts`. Checks the
  requirements and conflicts declared in `catalog.json` and works out a safe
  order for a batch of toggles. It never turns extra extensions on or off by
  itself.

## Pi-Config updates

- **Repo update.** `config-repo-update` fetches this repo's origin once at
  startup. If the branch is behind and the checkout is clean, it asks before
  fast-forwarding. It never stashes, rebases, resets, or merges. Check again
  with `/update-repo`.

## Skill management

- **Skill update lifecycle.** The core of `config-skill`. Compares local skills
  with their upstream copies, asks before applying updates, and records what
  it applied. It runs in the background and from `/update-skill`.

## Advisor

- **Advisor execution outcome.** The result of one advisor call: success,
  warning, or failure, with a code, message, model, budget used, whether
  context was cut, and token usage.

## Workflow runs

- **Workflow run control module.** `workflows-engine/lib/workflow-run-control.ts`.
  Keeps track of running workflows in the current session, so pause, stop,
  restart, and shutdown can find them.
- **Workflow run lifecycle.** `workflows-engine/lib/workflow-run.ts`. Runs one
  workflow from start to finish and saves each step, so a resumed run can skip
  finished steps. It also cleans up a run's worktrees when asked, but never
  deletes one with uncommitted changes.
- **Workflow run recovery.** `workflows-engine/lib/workflow-run-recovery.ts`.
  Loads a saved run. `events.jsonl` wins whenever it exists, even if it holds
  no events. `state.json` is only used when there is no event log.
- **Workflow run event module.** `workflows-engine/lib/workflow-run-events.ts`.
  Defines the workflow event types and rebuilds run state from them. Unknown
  event types are ignored on replay.
- **Workflow run persistence.** `events.jsonl` is the record of truth.
  `state.json` is a cached summary of it. Only one pi process may write a run
  directory at a time. Nothing enforces this.
- **Workflow worktree policy.** Workflow worktrees are never removed
  automatically. Explicit cleanup refuses dirty trees and never force-removes.

## Git

- **Git executor.** `_shared/git.ts`. Runs git with a timeout, an output limit,
  and cancellation, and parses its output. Two callers run git their own way on
  purpose: `tools-worktree` and one bounded remote fetch.
- **Managed worktree policies.** `.pi/worktrees/` gets worktrees from two
  places with different rules on purpose. The `/worktree create` command rejects
  bad ids and existing paths. The workflow runner cleans up ids and reuses
  existing paths when it resumes a run. Tests pin both behaviors, so don't
  merge them without a reason.

## Child processes

- **Child process module.** `_shared/child-process.ts`. Starts child pi
  processes, splits their output into lines, and stops them. It sends SIGTERM,
  waits, then sends SIGKILL. Subagents wait 3 seconds before the SIGKILL. The
  cache-effort runner waits 1 second. Subagents, plan mode's sandbox, cache
  effort, child observation, and file discovery all use it.

## Repository snapshots

- **Repository snapshot.** A read-only copy of a GitHub repo at one commit,
  stored under `.pi/repos`.
- **Repository snapshot helper.** `.pi/skills/github-repo-explorer/scripts/github-repo-snapshot.mjs`.
  A CLI that downloads, lists, locks, and removes snapshots.
- **GitHub repository exploration skill.** `.pi/skills/github-repo-explorer/SKILL.md`.
  Tells the agent to read remote repos through snapshots and to treat their
  contents as untrusted.

## Background work

- **Background notification delivery.** `_shared/background-notifications.ts`.
  Collects updates from monitors and background subagents. While the agent is
  busy, updates wait in a queue and arrive together as one message when it
  finishes. When the agent is idle, they arrive at once.
- **Monitor.** The `monitor_start` tool in `tools-monitor`. Watches a command
  or a log file in the background. A command sends one notification when it
  exits or times out. A log watch stops at its first alert or `done` match
  unless it is continuous. Stopping pi kills commands the monitor started, but
  never the process writing a watched log.

## Ollama Cloud catalog

- **Ollama catalog publication.** Saves a refreshed Ollama Cloud model list to
  pi's catalog and to the `models.json` file that child processes without
  extensions read. It also handles a refresh that partly fails or that a newer
  refresh has replaced.

## Subagents

- **Subagent assignment edit.** One change to which model and thinking level
  subagents use, either for all of them or for one named agent. It is saved to
  the current profile.
- **Subagent assignment resolution module.** `tools-subagents/config.ts`. Reads
  the `subagents` settings and works out each agent's model and thinking level,
  including `inherit`, `default`, and `main`. It also migrates the old settings
  format and produces the one "unknown agent" error message.
- **Subagent launch preparation.** Turns a `subagent` tool call into launch
  requests. It checks the agent names, resolves models, and computes cache
  keys. It doesn't schedule or start processes.
- **Subagent result status.** `pending`, `running`, `completed`, or `failed`.
  Read the status to find out how a run ended. Don't infer it from the exit
  code or error text.
- **Subagent child execution module.** Starts and runs one subagent's child pi
  process. It sets the child's tools and extensions, hands it the task, reads
  its JSON events, and cleans up however the child exits. Background children
  run in RPC mode so the user can message them. Foreground ones are one-shot.
- **Subagent conversation.** The transcript of one background subagent, plus
  the user's messages to it. A message steers a working agent or reopens a
  finished one. A reply after the run finished never changes the run's result.
- **Agent terminal.** A background subagent running as a full pi in a hidden
  terminal. The user's screen connects to it while main keeps running. The
  subagent's own `terminal-bridge.ts` reports events to main over a pipe.
- **Agent list.** The lines beneath the footer showing background subagents.
  `tools-subagents` draws it through `_shared/footer-panel.ts`, a slot that
  `ui-footer` renders.
- **Subagent invocation adapter.** Handles one `subagent` tool call in pi. It
  runs one task or several in parallel, streams progress, and formats the
  result.
- **Subagent execution module.** Schedules subagent runs, both waited-on and
  background. It enforces the concurrency limit, keeps finished background runs
  for `subagent_status` and `subagent_wait`, and handles cancellation. It all
  lives in memory, so it isn't shared between pi processes.
- **Repo query batch.** The read-only `repo_query` tool subagents use to read
  several files or searches in one call.

## Goals

- **Goal state module.** `goal-mode/goal-state.ts`. The saved goal and its
  status changes: set, pause, resume, edit, checkpoint, complete, block, hit a
  limit, and clear.
- **Goal runtime module.** `goal-mode/goal-runtime.ts`. Counts automatic
  continuation runs, decides whether the last run made progress, and decides
  whether to continue, skip, or stop.
- **Goal continuation lifecycle.** `goal-mode/goal-lifecycle.ts`. Rebuilds
  the goal when a session loads and sends at most one continuation message
  after each agent run.
- **Goal Pi adapter.** `goal-mode/index.ts`. Registers the `/goal`
  command, the `goal` tool, and the status widget with pi.
- **Goal command module.** `goal-mode/goal-commands.ts`. Parses `/goal`
  subcommands and picks the reply message. It asks for confirmation before
  replacing an existing goal. The prompt text that tells the agent about the
  goal is in `goal-prompts.ts`.

## Safety

- **Guardian.** A separate model call that reviews risky tool calls before they
  run (`policy-permissions/`). Each verdict is saved as an
  `auto-review-verdict` entry.
- **Guardian fallback.** If the Guardian can't give a usable answer, or its
  verdict can't be saved, pi asks you directly. Your answer decides, not the
  Guardian's.
- **Guardian evidence module.** `policy-permissions/guardian-evidence.ts`.
  Picks the conversation the Guardian sees. That is every user message since
  the session start or last compaction, plus the assistant replies to the
  three most recent ones.
- **Guardian review request.** What the Guardian is asked to judge: the
  evidence, any skill command you ran, and the proposed action. The action
  description is capped at 8,000 characters.
- **Guardian batch module.** `policy-permissions/guardian-batch.ts`. Puts
  calls that one codemode script starts in parallel into one review, up to 20
  at a time. If the group isn't approved, each call gets its own review.
  Dangerous commands, protected-path writes and snapshot removals are never
  grouped.
- **Guardian verdict protocol module.** `policy-permissions/guardian-verdict.ts`.
  Builds the Guardian's prompt and reads its answer. Anything malformed,
  ambiguous, or cut off counts as a denial.
- **Permission classification module.** `policy-permissions/permission-policy.ts`.
  Decides, for one tool call in the current mode, whether to block it, allow
  it, ask you, or ask the Guardian, and writes the question text.
- **Protected path.** A file whose change could run code later, hold
  credentials, or change how the agent is controlled. Examples are `.git/`,
  git hooks, project `.pi` settings, `~/.pi/`, shell startup files, `~/.ssh`,
  `.npmrc`, `.vscode/`, and the permission extension's own source. The list is
  in `policy-permissions/protected-paths.ts`. In auto-review mode, any write to
  one goes to the Guardian, even inside the workspace.
- **Permission enforcement lifecycle.** The part of `policy-permissions` that
  carries out the classification. It asks you or the Guardian, remembers
  one-time approvals, and records denials.
- **Permission-mode registry.** `policy-permissions/mode-registry.ts`. The list
  of permission modes, with their aliases, labels, descriptions, system-prompt
  text, and what happens when no UI is available to ask.
