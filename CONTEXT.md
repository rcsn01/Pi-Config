# Domain vocabulary

Shared terms for architecture work in this repo. One line per concept; extend
it when a design conversation names something new. The code lives in
`.pi/extensions/` — shared machinery in `_shared/`, one directory per
extension.

## Session & usage

- **Session entry** — one persisted record in a session file or live session
  (`message`, `model_change`, `custom`, `custom_message`, `compaction`,
  `branch_summary`, …). Carries `id`/`parentId` for the branch tree.
- **Usage classifier** — the single walker (`classifySessionEntries` in
  `_shared/usage.ts`) that turns session entries into classified usage
  entries. One rule; ui-context and the telemetry-usage store and payload
  consume it. ui-footer no longer shows usage totals; it shows context usage
  and a prompt-cache countdown (`ui-footer/cache-timer.ts`).
- **Classified usage entry** — one usage-bearing record: `{id, mode, model,
  input, output, cacheRead, cacheWrite, cost, turns}`.
- **Mode** — the exclusive bucket a record belongs to: `main`, `plan`,
  `subagent`, `advisor`, `guardian`. Plan mode is tracked per branch via
  `plan-mode-state` entries.
- **Usage snapshot** — the per-session view (`collectUsageSnapshot`):
  `session` is the union of all modes, `models` attributes usage to the
  producing model.
- **Accumulator** — a thin consumer that sums classified usage entries into
  an output shape (snapshot totals, per-mode totals). Classification rules
  never live here.
- **Usage table** — the bordered TUI renderer in `ui-context/usage-tables.ts`
  that turns usage rows into tables; layout fallbacks live behind its two
  functions.
- **Tool-output retention module** — the deep in-process module beside Provider
  Headroom that owns configuration, tool eligibility, query derivation,
  fresh-result rewriting, historical provider projection, cross-turn
  deduplication, CCR state and retrieval, and their ordering. Reduction ranking
  derives its query in the module: the fresh query from the live Session context
  entries the Pi adapter supplies as a raw parameter per rewrite,
  and the historical query from the projected messages themselves; no interface
  carries a query. Provider Headroom's Pi hooks and custom compaction are
  adapters at its shared registry seam. The Session transcript remains
  authoritative: fresh patches persist with the tool result, while historical
  and compaction projections do not rewrite old Session messages.
- **CCR entry** — a versioned, hash-addressed original tool output stored either
  in fresh tool-result details or as a custom Session entry for a historical
  projection. Retrieval state is rebuilt from the active branch only.
- **Historical projection** — a non-mutating provider view of canonical Session
  messages after eligible old tool outputs are reduced and exact later copies
  are deduplicated. Normal context requests and custom compaction use the same
  projection.
- **Custom compaction** — the cache-aware summarizer request assembled from a
  fixed Session branch snapshot. It applies optional Tool-output retention
  before provider conversion without changing the retained boundary or Session
  entries.

- **Pre-expiry compaction** — `session-compaction/expiry-compaction.ts`. A
  timer set to `lastCacheTouch + TTL − margin`, where the margin is half of
  pi's cache-warming head start, so pi's refreshes always land first. A `warm`
  cache-warming decision re-checks once the refresh should have landed. When
  the timer fires in an idle session, `evaluateExpiryCompaction` compares the
  compaction's cost with `RETURN_PROBABILITY` times the cheaper cache write on
  the next message. Runs through `ctx.compact()`, so it uses Custom compaction,
  and publishes `session-compaction:state` with source `cache_expiry` and
  `resumesRun: false`. Off with `sessionCompaction.expiryCompaction: false`.
  With Main-agent long cache it times against the 1-hour lifetime, prices the
  rewrite at twice the input price, and ignores pi's warming decisions.
- **Main-agent long cache** — `session-long-cache`. Leaves
  `PI_CACHE_RETENTION` unset and adds `ttl: "1h"` to every `cache_control`
  marker of the main agent's Anthropic Messages payloads in
  `before_provider_request`, then stops pi's cache warming for those models.
  Subagent children (`--no-extensions`) and the Guardian session
  (`noExtensions`) never load it, so they stay on 5 minutes. While loaded it
  sets a process flag (`setMainAgentLongCache`).
- **Prompt cache helpers** — `_shared/prompt-cache.ts`.
  `mainAgentCacheRetention` is the main agent's tier: long when
  `PI_CACHE_RETENTION=long`, or when the flag is set and
  `supportsLongCacheUpgrade(model)`. `mainAgentCacheExpiry` is the latest cache
  touch plus that tier's lifetime, except that a write Anthropic reports as
  5-minute (`cacheWrite1h` below `cacheWrite`) keeps 5 minutes. Shared by the
  ui-footer countdown, Pre-expiry compaction, and Custom compaction (which
  sends `cacheRetention: "long"` to match the agent's markers).

## Thinking rows

- **Thinking run** — consecutive thinking blocks of one assistant message that
  pi draws as one row; runs whose blocks are all empty are skipped.
  `ui-thinking-preview/preview.ts` mirrors that grouping so its run indexes
  match pi's rows.
- **Thinking preview** — the collapsed row's text: the newest block's leading
  bold or heading title, else its first sentence, cut at 160 characters.
  `ui-thinking-preview` wraps `AssistantMessageComponent.updateContent` and
  rewrites each collapsed row's label after pi builds it; when the rows do not
  line up with the runs it leaves pi's label. The expanded row is pi's full
  thinking text, which for Claude and OpenAI is already the provider's
  summary.

## Tool rows

- **Tool run** — consecutive tool calls that pi draws with nothing in between,
  computed by `ui-tool-groups/groups.ts` from `buildContextEntries()` plus the
  assistant message still streaming. A run ends at visible assistant text or
  thinking, user and summary messages, displayed custom messages, the custom
  entries in `VISIBLE_CUSTOM_ENTRY_TYPES`, and `OWN_ROW_TOOLS`. The run's id is
  its first tool call id.
- **Collapsed tool rows** — `ui-tool-groups` wraps every other tool's renderers
  through `registerToolRenderer` with `renderShell: "self"`. A closed run draws
  only its first row, as the summary line; open runs (header click or pi's
  expand-all) draw each tool inside a copy of pi's default shell. Rows record
  what they drew as a signature, and a deferred reconcile redraws rows whose
  wanted signature changed. HTML export contexts pass through unwrapped.

## TUI editor slot

- **Editor slot module** — the shared module in `_shared/editor-slot.ts` that
  owns Pi's single TUI editor slot behind one interface: the silent `/model`
  routing editor base class and grammar, Session-owned `/model` and
  input-interception handler registrations, and Session editor lifetimes. Each
  new registration is associated with the exact `SessionStartEvent` token and
  may provide an Editor, a model handler, an input handler, or a valid
  combination. The module owns automatic shutdown, identity-safe replacement
  and stale cleanup, ownership-safe early disposal, and token- and
  timer-handle-guarded deferred flushes. The highest-priority current Editor
  contribution wins, with latest registration breaking ties, and the module
  reapplies the thinking border. ui-model-selector and ui-message-history are
  adapters at its seam; ui-steer-input contributes to the separate single Tab
  input-handler slot that the routing base class consults while the agent
  streams, so no streaming editor swap exists. The only external swap is the
  synchronous Plan Review command bridge.

## Status line

- **Status-line registry** — the pure in-process module in
  `_shared/status-registry.ts` that owns the extension status-id vocabulary:
  declaration of id, semantic theme style, canonical order, and footer
  placement, shared across extensions through a `Symbol.for` globalThis key
  because the extension loader gives each extension its own copy of shared
  modules. Setters declare at their own seam beside their `ctx.ui.setStatus`
  calls; ui-footer renders order, style, and placement from the registry
  and keeps truncation and text sanitizing. Placement is `left`/`right` on
  the extension status row, or `stats` for the right side of the
  context/cache row (config-profiles, policy-permissions). Undeclared ids fall back
  to muted style and tail ordering. Adapters: config-profiles,
  policy-permissions, workflows-plan (`plan`, `plan-pending`, `plan-runtime`),
  workflows-engine, workflows-side-conversation, tools-advisor (right
  placement), telemetry-cache-effort, and tools-monitor.

- **Profile model slot registry** — `_shared/profile-model-slots.ts`, built
  like the status-line registry (`Symbol.for` globalThis key, re-declare
  replaces). Each extension that stores a model in a Profile document
  declares one slot per model: `describe(document)` for a one-line summary
  and `edit(ctx, settingsPath)` to run its own picker and save to any Profile
  path. Adapters: ui-model-selector (`main`, `plan`), tools-subagents
  (`subagents`), tools-advisor (`advisor`), policy-permissions (`guardian`).
  The `/profile` editor (`e` on a profile) lists the slots; editing the
  session's own Profile ends with a `reapply-active` Profile transition
  (apply model, reload).

## Telemetry dashboards

- **Usage dashboard** — the `/global-usage` dashboard: scans session files into
  a usage snapshot and serves it to the browser.
- **Analysis dashboard** — the `/analysis` dashboard: captures provider
  request/response events as inspectable records.
- **Analysis capture module** — the deep in-process module that owns event
  correlation, record retention, payload analysis, activity classification,
  byte accounting, pause state, and diagnostics behind one synchronous
  interface. Analysis dashboard lifecycle and Pi event adaptation stay
  outside.
- **Analysis activities** — provider-request signals are user input and tool
  results; provider-response signals are thinking, assistant output, and
  tool-call requests. Local tool execution is intentionally not a separate
  activity because a tool result is the provider-visible evidence of execution;
  tool schemas remain payload sections.
- **Analysis observation adapter**: the deep Pi-facing module that registers
  observation hooks, owns Main and Compaction source identity, translates Pi events
  into Observability events, and pairs Compaction preparation with success or failure
  cleanup. Analysis dashboard and Analysis capture module lifecycles stay outside.
- **Child observation module** — the shared best-effort module that carries
  Observability events from a child Pi process into the parent process. It owns
  conditional child-extension loading, pipe setup, source attribution, and
  publication, and delegates UTF-8 line framing with the 8 MiB bounded-line
  discard to the Child process module while keeping frame parsing, validation,
  and its trailing-whitespace adapter callback here; observed work never fails
  because observation failed.
- **Persistent dashboard runtime** — the deep lifetime and server lifecycle
  module in `_shared/dashboard-runtime.ts` both dashboards sit on: one runtime
  per symbol key; lazy server adapters, coalesced start/close, close/start
  ordering, claim/release, orphan grace, and close-on-quit hide behind it.
- **Dashboard request lifecycle** — the shared inline-browser module in
  `_shared/dashboard-request-lifecycle.ts`: consumes and removes the capability
  token, owns authenticated JSON requests and structured failures, supersedes
  reads per named stream, supports explicit cancellation, and coalesces named
  mutations. Analysis and Usage remain separate dashboard adapters.
- **Dashboard selection memory** — the shared inline-browser behavior in the
  Dashboard client shell (`dashCreateSelectionMemory`): per-view memory of the
  visitor's selection. `store(view, key)` records the current choice and never
  erases it with a null; `keep(view, keys)` returns the stored key while it is
  still offered, otherwise falls back to the first offered key (adapters order
  keys so the first offer is their default) and persists that fallback. Empty
  offerings return null without touching memory. View keys and composite row
  keys stay page-adapter vocabulary.
- **Dashboard list/detail workspace** — the shared inline-browser behavior in the
  Dashboard client shell (`dashCreateListDetailWorkspace`): one workspace per page owns
  the list/detail choreography behind a single `sync` entry point. It auto-remembers
  the last rendered selection into the Dashboard selection memory through its own scope
  snapshot (adapters mutate freely and never hand-write the store), reconciles the
  offered keys through the memory's keep fallback, drives one adapter hook that
  re-renders all list DOM, and owns the detail phase: render-if-changed fingerprint,
  the staleness `isCurrent` guard handed to the detail render, failure invalidation,
  and the empty state. Adapters keep every line of row and detail DOM, the fetch
  itself, and the meaning of keys and scope keys (composite page-adapter vocabulary).
  Analysis dashboard (two lists, two-level selection, async detail) and Usage dashboard
  (one listbox, synchronous detail) are its two adapters.
- **Dashboard client shell** — the shared inline-browser module in
  `_shared/dashboard-client.ts` that both telemetry dashboard pages load
  before their page clients: one capability-token guard, one roving-tablist
  behavior built from tab data, the Dashboard selection memory, the Dashboard
  list/detail workspace, shared workspace/selected-row/empty-state styles in
  `_shared/dashboard-styles.ts`, and shared DOM and number-formatting helpers,
  including cost formatting with per-adapter precision (`dashFormatCost`). Usage
  and Analysis keep only their data rendering; tab data, statuses, fetch paths,
  and polling policy stay in the adapters.

## Subscriptions & quotas

- **Subscription probe** — the shared probe machinery in
  `provider-usage/src/probe.ts`: bounded fetch (timeout, abort,
  response-size limit), the 15-minute staleness policy, the result states
  (`ok`, `auth-required`, `unavailable`, `contract-unknown`), and the card
  row builders in `card.ts`. One probe, N provider adapters.
- **Provider probe adapter** — one provider's wire contract behind the
  probe seam (`codex` and `ollama` in `provider-usage/`): request auth,
  header candidates, contract check, normalization, and card text. Adding a
  provider means adding an adapter, never copying the probe.
- **Codex slot usage client** — the all-slot coordinator in
  `provider-usage/src/codex-slots.ts`: resolves each logical Pi Codex slot
  through the native OAuth provider, coalesces duplicate account requests,
  caches normalized results by an opaque account identity, and returns one
  safe result per slot without switching the active slot.

## Codex authentication

- **Codex credential slot** — one named account in the global
  `provider-codex` store. The active slot owns Pi's canonical `openai-codex`
  credential; inactive slots hold valid OAuth credentials in `auth.json`.
- **Logical slot auth callback** — the callback-scoped seam exposed by
  `CodexCredentialSlotStore.withRequestAuth()`. It supplies transient Pi
  request headers and an opaque cache identity while reusing native OAuth
  refresh and locking; callers cannot persist or render the credential through
  this API.

## Settings & profiles

- **Settings document** — the `.pi/settings.json` document and the shared
  read/mutate machinery in `_shared/settings-document.ts`; its canonical path
  is composed at extension entry points and passed through their dependency
  interfaces rather than rediscovered by leaf stores.
- **Per-project document** — the `.pi/pi-config.json` document and the deep
  trust-gated module in `_shared/pi-config.ts` that owns it: path composition,
  the project-trust capability probe, trust-gated document reads and namespace
  mutations, atomic writes, and sibling/unknown-key preservation behind one
  interface. Every accessor takes an explicit `projectTrusted` input and
  treats untrusted projects as "nothing declared" without touching the file.
  Namespace semantics stay with their domain owners (Profile validation in
  profile-document, approval mode in mode-store, exec rules in command-policy);
  the module owns document mechanics and the trust gate. Mutation is a
  synchronous read-modify-write, atomic per call because it never interleaves
  in-process; cross-process concurrent writes to one document remain
  unsupported. Trust-evaluation timing (re-evaluated per event in the
  enforcement lifecycle) is caller-owned; the `profile` key is not
  trust-gated.
- **Profile** — a full settings document in `.pi/profiles/<name>.json`;
  switching replaces the active document. The active Profile marker is the
  `profile` key of the Per-project document, read and written regardless of
  project trust.
- **Profile transition lifecycle** — the deep in-process module in
  `config-profiles/` that owns switch, create-and-activate, and active-Profile
  deletion ordering through model application, transition notices, and reload.
  Profile prompts and Pi adaptation stay outside.
- **Session profile binding** — the deep module in
  `_shared/session-profile-binding.ts` that resolves one immutable binding per
  `session_start`, owns entry/handoff/marker/reload precedence and validated
  Profile persistence, supplies the concrete Settings document path, applies
  Profile-aware adapter paths before stable initialization, isolates adapter
  failures, performs reverse cleanup, and owns the `session_start`/`session_shutdown`
  Pi event wiring that connects every registration to Session boundaries.
  Registration accepts the required Settings document path plus an optional
  custom Profiles directory; when the latter is omitted, it is derived next to
  the Settings document.
- **Session profile transfer** — explicit retention of the resolved Profile when
  one fresh Session replaces another; cancellation leaves the original Session
  and its Profile unchanged.
- **Plan Mode lifecycle** — the deep orchestration module that owns live Plan
  State, transitions, Profile rollback, tool projection, proposed-plan state,
  and ordering across Plan Runtime and Plan Review. Its events carry the raw
  ExtensionContext, and every effect runs guarded by Plan session currency.
  Its internal Plan session currency, Pending-mode queue, and Plan profile
  transition seams live beside it in `workflows-plan/` and are private to its
  implementation; the orchestration core keeps branch reconstruction, state
  commits, tool projection, prompt/turn guarding, and Plan Review host
  construction, and routes every guarded Profile application, persistence,
  default preservation, and rollback through the Plan profile transition seam.
- **Plan profile transition** — the internal module in
  `workflows-plan/plan-profile-transition.ts` that owns one Profile transition
  guarded through the Plan guarded effect seam: apply a target Profile through
  Pi (unguarded head, so the apply runs even when the Session went stale at
  entry), then persist it to the Session's Plan-mode persistence (skipping
  default-sentinel profiles) and preserve captured normal defaults as guarded
  steps, and, when a step fails after the target applied, roll back to a
  fallback Profile before reporting the primary and rollback errors as data.
  Its host supplies guarded runs (`createGuard(session)`) instead of a raw
  currency predicate, so staleness checking is not re-declared inside the
  transition. It owns the transition marker; notification text, Plan State
  commits, tool projection, and runtime warming stay in the lifecycle core.
- **Plan selection transition** — the marker the Plan profile transition
  module holds while a guarded Profile application or restoration is in
  flight; Model and thinking feedback emitted while this marker is active is
  not treated as a user selection.
- **Plan Review host** — the narrow dependency interface the Plan Review
  controller receives instead of the whole lifecycle: plan snapshot access,
  session-profile binding lookup, Plan Mode enter/exit, prompted-plan
  marking, reviewed-plan restore, transcript entries, and user messages.
  The Plan Mode lifecycle constructs the implementation inline.
- **Plan session currency** — the internal module in `plan-currency.ts` that
  owns the Plan Mode lifecycle's current `PlanSession` identity plus monotonic
  lifecycle generation: Session start binding, branch-change generation
  advance, Session-stop teardown, Session-id resolution, and staleness
  checks. `isCurrent` is checked at operation-specific asynchronous
  boundaries so stale flows abandon before their next effect; flows declare
  those boundaries as Plan guarded effects instead of hand-writing checks.
  Plan Review receives the same meaning through a captured snapshot `isCurrent`
  callback, without depending on generation mechanics.
- **Plan guarded effect** — one currency-guarded effect run, created by
  `PlanCurrency.guard(session, whileValid?)`: the caller declares steps, the
  runner re-evaluates staleness live before every step and after the last,
  abandons remaining steps silently on staleness, and reports staleness as a
  boolean. Step errors propagate untouched (error boundaries stay
  caller-owned); the compound mode predicate is declared once per run; effects
  that must run even when stale stay outside the run as an unguarded head.
- **Pending-mode queue** — the internal module in `plan-pending-mode.ts` that
  defers mode switches and `/plan` tasks issued while the agent is busy. It
  owns the queued request, its `plan-pending` status surface, application at
  agent settle, and cancellation on Session start, branch change, and Session
  stop; the enter/exit transitions it defers stay in the lifecycle core.
- **Model reference** — one designation of a model in qualified
  (`provider/model`), bare-id, or `provider/model:thinking` shape. The Model
  reference module in `_shared/model-reference.ts` owns parsing, resolution
  against a model lookup with refresh and the scoped-models invariant (default
  enforce, explicitly waivable), typed resolution errors, and shared
  context-window validation; adapters render their own error text. Symbolic
  vocabularies (`main`, `default` sentinels) stay domain-owned.
  Pi-native-defaults read/write live in `pi-defaults.ts`.
- **Model-selection lifecycle** — the deep in-process module in
  `ui-model-selector/` that owns one Session's operation admission, disposal
  draining, initialization decisions, interactive selection ordering, Profile
  persistence outcomes, and context-reduction and compaction policy. Pi
  adaptation and Session profile binding stay outside.
- **Model-selection persistence** — fixed-path, Profile-aware storage of one
  mode's model selection, constructed from an immutable Session profile binding;
  it preserves other modes and unrelated Settings document fields.
- **Model-selection runtime** — the deep in-process module in
  `_shared/model-selection-runtime.ts` that owns the stored→runtime mapping: sentinel
  resolution against Pi native defaults, the Model reference lookup, the verbatim
  context-window contract (stored numeric windows commit verbatim; 128K→256K normalization
  reaches only catalogue-resolved models on the apply path and the current model on the sync
  path), thinking survival across `setModel`, the commit ordering and its read-back, the sync
  path (reconcile the current model with a stored profile without changing provider/modelId or
  touching the catalogue), and the no-auth error mode. Model-selection lifecycle decides when
  to apply or synchronize and owns outcome semantics; Model-selection persistence stays the
  Settings document seam.

## Extension toggles

- **Extension toggle** — a requested change to the enabled Extension set; the
  resulting set must satisfy each enabled Extension's declared requirements
  and conflicts.
- **Extension dependency rules** — the pure graph operations in
  `config-feature-flag/catalog.ts` that own requirement and conflict meaning:
  graph validity, selection and disablement validation, and deterministic
  requirement-safe ordering for requested toggle batches. The Extension toggle
  module owns filesystem inspection, directory moves, and partial outcomes. A
  toggle does not automatically add requirements or remove dependents.

## Pi-Config updates

- `config-repo-update` resolves its real source path to target this checkout, not the session project. It fetches origin once at interactive/RPC startup and supports `/update-repo` for manual checks. Only a clean, non-diverged branch with no unfinished Git operation gets a confirmation dialog. `git.ts` revalidates the approved branch, HEAD, origin URL, target commit, and checkout before applying the pinned fast-forward. No stash, rebase, reset, merge commit, model message, or automatic reload is used. Session shutdown aborts and drains active work. The extension catalog enables it by default.

## Skill management

- **Skill update lifecycle**: the deep in-process module in `config-skill/` that
  owns local and upstream Skill state, refresh and apply ordering, snapshot
  replacement, confirmation requirements, persistence timing, and expected
  failure outcomes for background checks and `/update-skill`. Pi command and TUI
  rendering stay in the interaction adapter; Git process execution stays behind
  an internal seam.

## Advisor tooling

- **Advisor execution outcome** — the structured result of one Advisor run:
  success, warning, or failure with a stable code, message, model, budget effect,
  truncation state, and optional usage. The Advisor runner owns outcome meaning;
  one Pi adapter owns tool text, details, error flags, and legacy result reading.

## Workflow runs

- **Workflow run control module** — `workflows-engine/lib/workflow-run-control.ts` owns the session-local active-run registry, execute/restart dispatch, pause/stop lookup, operation settlement classification, settled-entry cleanup, and shutdown stop-and-drain behind `WorkflowRunControl`. The production singleton preserves one process-local command-control registry. It does not clean managed worktrees. `commands.ts` prepares runs and owns Pi notifications and result messages.
- **Workflow run lifecycle** — `workflows-engine/lib/workflow-run.ts` remains authoritative for one durable run's execution, pause and stop control, durable-key replay, agent admission, worktree result mapping and explicit cleanup, lifecycle writes, persistence ordering, and process-local lease behind `WorkflowRunHandle` and `WorkflowRunModule`. Managed-worktree cleanup recovers private run state, rejects active owners, validates recorded paths, preserves dirty trees, and returns per-target outcomes. Its coordinator serializes recovery, cleanup, and lifecycle event/projection operations by canonical run storage root and rejects a second active operation. It does not serialize unrelated persistence work such as artifact writes. The command adapter and run control module do not read or mutate reducer state.
- **Workflow run recovery** — `workflows-engine/lib/workflow-run-recovery.ts` opens validated private `RunState` above the `RunPersistence` adapter seam. It reads `events.jsonl` first. An existing log is authoritative, including an existing log with zero parsed events, which is an error. Only a missing log permits validated `state.json` fallback. Valid event-derived state repairs the projection on a best-effort basis. Workflow run lifecycle callers retain coordinator serialization around recovery.
- **Workflow run event module** — the pure in-process module in `workflows-engine/lib/workflow-run-events.ts` owns the engine event vocabulary, compatibility interpretation, live reduction, and durable replay behind a typed write interface and an open durable-read interface. Unknown events remain replayable no-ops after `run_created`; legacy Workflow and usage aliases remain event interpretation. The Workflow run lifecycle retains append, reduction, and projection ordering.
- **Workflow run persistence** — `events.jsonl` is canonical and `state.json` is its materialized projection. `workflow-run-state.ts` owns materialized state shape and read-model validation. `run-store.ts` owns file I/O, JSONL record-shape checks, and path safety, but not event interpretation. Recovery and lifecycle event/projection operations are serialized only within one Pi process. There is no cross-process lock, so two processes writing one run directory remain unsupported.
- **Workflow worktree policy** — the run lifecycle keeps normalization, replay reuse, preservation metadata, and explicit cleanup rules private. `preserve` is carried metadata; there is no automatic worktree removal. Explicit cleanup ignores `preserve`, refuses dirty trees, never force-removes, and can find admitted worktrees whose agents later fail. It shares the Git executor and artifact collector, but remains separate from `tools-worktree`.

## Git machinery

- **Git executor** — the deep module in `_shared/git.ts` that owns bounded git
  process execution: timeout, abort, output caps, failure semantics, porcelain
  parsing, and working-tree diff collection. One executor, N callers. The
  Repository store's bounded remote fetch and tools-worktree's host-exec
  adapter sit deliberately outside it.
- **Managed worktree policies** — the two deliberately different creation
  policies for `.pi/worktrees/`: the public `tools-worktree` tool strictly
  validates caller-supplied ids and refuses existing paths and branches,
  while the workflow runner normalizes ids (generated or user-supplied),
  reuses an existing path for replay, and attaches preservation metadata.
  Both are pinned by characterization tests; do not merge them behind one
  shared store without new evidence.

## Child processes

- **Child process module** — the deep in-process module in
  `_shared/child-process.ts` that owns how Pi re-invokes itself, how child
  output is framed into lines, how child process lifetimes end, and how
  children are spawned into their own process group: exact invocation
  resolution (realpath of the running entry, Bun fallback, PATH `pi`), UTF-8
  line framing with optional bounded-line discard, the detached
  spawn-into-group pattern (spawn off Windows, abort and deadline → immediate
  group kill, settle-once, caller-declared kill-at-settle descendant policy),
  and termination escalation (SIGTERM → grace → SIGKILL; the cache-effort
  child runner waits a 1,000 ms grace plus a 1,000 ms post-kill wait, while
  subagent child execution grants a 3,000 ms grace) plus the immediate group
  kill for sandbox teardown. The Plan sandbox and workspace runners consume
  the spawn-into-group pattern; the Subagent child execution module, the
  cache-effort child runner, the Child observation module, and file discovery
  consume the module's framing and termination mechanics at its seam. The Git
  executor keeps its own bounded output accumulation by design.

## Repository snapshots

- **Repository snapshot** — an immutable, commit-pinned source tree under `.pi/repos`.
- **Repository snapshot helper** — the deep module in `.pi/skills/github-repo-explorer/scripts/github-repo-snapshot.mjs` that owns acquisition, manifests, limits, listing, locking, and explicit removal behind a small CLI interface.
- **GitHub repository exploration skill** — the project skill at `.pi/skills/github-repo-explorer/SKILL.md`; it directs remote inspection through the helper and the built-in file tools while keeping repository files treated as untrusted data.

## Background monitors

- **Background notification delivery** — `_shared/background-notifications.ts`
  coordinates monitor and subagent updates through the shared extension event bus.
  Busy-session updates remain in one FIFO queue until `agent_before_settle`, which
  atomically drains them into one custom message and requests one continuation.
  Each item retains source, run ID, timestamp, content, and original details.
  Idle arrivals deliver immediately with no batching timer. Explicit monitor
  completion acknowledgements are checked at drain time; earlier alerts remain.
  Runtime shutdown and branch replacement clear pending updates.

- **Monitor** is a session-scoped watcher in `tools-monitor`. Prefer bash unless useful independent work can overlap. Commands notify once on exit or expiry; intermediate alerts are retained, not delivered. Log watches require `done`, a pid, or explicit `continuous: true`. By default the first alert or done match ends a log watch; continuous mode batches alerts and still ends on done, pid exit, stop, or expiry. Continuous watching is for user-requested ongoing observation only. Progress stays in the status line. Successful results are compact; failures and alerts include a short excerpt, with retained output available through `monitor_status`. Stopping a watch suppresses its queued alerts; reading a finished result through status or stop acknowledges its queued completion. Collect required results and stop unnecessary watches before the final answer. Owned commands die on stop, expiry, or session shutdown; external log writers are never killed. Policy permissions classify `monitor_start` as bash (command) or read (log path).

## Ollama Cloud catalog

- **Ollama catalog publication** — the deep consistency operation that applies
  one refresh outcome to native catalog persistence and the static `models.json`
  catalog used by extension-less child processes. It owns restore and cooldown
  bootstrap, partial-failure persistence, supersession, and best-effort static
  writes; fetching and model assembly stay outside.

## Subagent tooling

- **Subagent assignment edit** — one semantic model/thinking change for either all
  Subagents or one named Subagent. It owns set, inherit, and Pi-default meaning;
  the same edit is previewed in memory and committed atomically to the current
  Profile's Settings document.
- **Subagent assignment resolution module** — the deep in-process module in
  `tools-subagents/config.ts` that owns assignment parsing and precedence, the
  target-aware current model and thinking choices shown for `all` or one agent
  including legacy direct-model suffix interpretation, semantic model and thinking
  changes, Profile-aware `subagents` namespace persistence, legacy fallback and
  migration, preview resolution, and batch launch resolution. It uses the parsed
  `ExtensionConfig` snapshot supplied by execution or reads one effective
  Settings/legacy namespace, and captures Main once per batch. Only full config
  loads validate `maxConcurrency`. It also owns the assignment edit
  vocabulary parsed from raw settings (`inherit`, `default`, `main|provider/model[:thinking]`),
  the picker-facing current-selection meaning (model picker value, the explicitly stored
  setting, and the pending-model thinking value, resolved together with the pending preview),
  the canonical roster lookup and its single unknown-target error format — shared by the
  command adapter, launch preparation, and the registry, with the `all` command sentinel
  layered on top of it for assignment targets only — and the Main-model rule
  (`canonicalMainModel`).
  `_shared/settings-document.ts` remains the Settings document
  seam. The Pi `/subagents` command adapter owns catalogue access, TUI flow, and
  notifications. Context-window settings remain display metadata; the child gets
  its actual context window from the selected model's catalogue entry.
- **Subagent launch preparation** — the deep in-process module that turns raw single
  or parallel Subagent requests into prepared child launches. It owns one registry
  snapshot, whole-request-set agent validation, task normalization, one ordered batch
  of model and thinking resolution, and cache-affinity identity derivation. It forwards
  an optional parsed config snapshot without interpreting it. The assignment resolver
  uses that snapshot or reads one effective Settings/legacy namespace; edits after that
  view is created apply on the next call. Scheduling and child process lifetime stay outside.
  Named-request resolution delegates to the Subagent
  assignment resolution module's canonical roster lookup, so one unknown-agent error
  format is shared with the registry and the `/subagents` command adapter.
- **Subagent result status** — the authoritative `AgentProgress.status` meaning
  shared across Subagent execution, invocation, rendering, and Workflow.
  `pending` and `running` are nonterminal; `completed` and `failed` are terminal.
  The Child event ingestion module computes terminal status from the process
  outcome and captured error. Consumers read status instead of inferring outcome
  from `exitCode` or `progress.error`, which remain diagnostics.
- **Subagent child execution module** — the deep process-lifetime module for one
  resolved Subagent launch. It owns built-in and extension-backed child tool
  meaning, mandatory runtime extensions, availability diagnostics, pre-launch
  admission, tool and extension argument ordering and deduplication, private
  prompt and task files, child observation setup, and process spawning; Pi
  invocation resolution and termination escalation (a 3,000 ms
  SIGTERM→SIGKILL grace) are delegated to the Child process module, and
  cleanup runs on every exit path. `/subagents` is an adapter at this
  seam and renders the module's structured diagnostics. It also owns child-tool
  diagnostic rendering in both forms — the short status form and the
  launch-failure sentence — beside the diagnostic union. Its private Child event
  ingestion module delegates stdout framing to the Child process module and owns
  JSON event meaning, progress and usage
  state, terminal Subagent result status, timing input, output selection,
  truncation, and terminal result construction. It delivers authoritative
  progress to consumers in emission order per child, and child execution settles
  only after asynchronous progress consumption settles. It receives prepared
  requests; Pi result rendering stays in the invocation adapter.
- **Subagent invocation adapter** — the Pi-facing deep module for one `subagent`
  tool call: selects single or parallel mode, publishes immutable live snapshots,
  formats final text and details, and reads authoritative Subagent result status
  when applying Pi's error flag. The Subagent execution module owns scheduling
  and calls child execution directly.
- **Subagent execution module**: the deep in-process module for Session-owned
  background work and awaited one-task/batch execution. Its private composition
  keeps `session-execution.ts` responsible for readiness, branch replacement,
  retirement, temporary background admission gating, guarded host effects,
  at-most-once delivery attempts, status timers, and identity-safe registration
  behind the cross-extension Subagent service seam. Callers use lifecycle events,
  background submission and restricted list/get/wait/cancel controls, not the
  retained-run manager. `subagent-runs.ts` owns immutable retained snapshots,
  validation, per-run cancellation, wait subscriptions, eviction and bounded
  disposal. `subagent-execution.ts` keeps launch preparation dispatch, named
  resolution through Subagent launch preparation, one aggregate FIFO scheduler
  per execution instance, local batch limits, ordered results, immutable task-state
  snapshots and missing-terminal-event repair while preserving progress-consumer
  and execution rejection identity. Direct `runSubagent()` and every `prepareBatch()`
  load full config once, validate concurrency and update that instance's budget;
  a batch caller override can lower but not raise it. Empty launch preparation
  reads neither registry nor assignments, but empty execution batches still load
  concurrency config. Each extension instance shares its execution across branches,
  background work, foreground tools and its registered facade. Direct exported
  helpers keep a separate compatibility instance. Configuration paths/preparation
  and concrete Pi effects remain in the extension adapter; Plan policy remains
  with Plan Mode lifecycle. These are in-process snapshots, not a filesystem lock
  or a cross-process transaction. Direct one-task calls preserve native progress
  callbacks; the Pi invocation adapter uses the batch snapshot path. Child process
  lifetime stays behind the Subagent child execution seam.
- **Repo query batch** — the read-only batched evidence tool (`repo_query`) behind
  the subagent runner: one `executeRepoQuery` interface; validation, path safety,
  dedupe, truncation, and formatting hide inside.

## Goal tracking

- **Goal state module** — the pure module in `workflows-goal/goal-state.ts`
  that owns validated persisted Goal state, stable goal identity, legacy
  session-entry migration (including the cleared tombstone), structured
  completion evidence, and every set/pause/resume/edit/checkpoint/complete/
  block/limit/clear transition as immutable operations with injected
  timestamps. The lifecycle requests state-entry writes; the Pi adapter
  performs those writes and renders the widget/tool result.
- **Goal runtime module** — the pure module in `workflows-goal/goal-runtime.ts`
  that owns persisted automatic-run counters, matching-goal reconstruction,
  multi-turn progress/failure classification, continuation charging, bounded
  continue/skip/stop decisions, and shared runtime-line formatting. The Goal
  lifecycle identifies hidden runs, persists runtime snapshots through its host,
  coordinates extension-owned compaction, and sends at most one continuation
  after `agent_settled`.
- **Goal continuation lifecycle** — the deep in-process module in
  `workflows-goal/goal-lifecycle.ts`. `GoalLifecycle` owns the live Goal and
  runtime aggregate, Session reconstruction/reset, hidden-run correlation,
  compaction deferral, settlement ordering, runtime persistence requests, and
  at-most-one continuation scheduling. Its host interface keeps Pi effects and
  current Session facts out of the module and gives tests a deterministic seam.
- **Goal Pi adapter** — `workflows-goal/index.ts` registers Pi events, the Goal
  command and tool, TypeBox schemas, host effects, `GoalStatusWidget`, and
  Pi-facing tool rendering. It holds the current host reference but no live
  Goal or runtime lifecycle state.
- **Goal command module** — the pure module in
  `workflows-goal/goal-commands.ts` that owns the `/goal` command surface
  behind `runGoalCommand(goal, args, now, host)`: subcommand parsing, the
  transition→message policy for every arm, the replacement-confirmation
  requirement and its question text, the kickoff message, and status
  formatting. One outcome carries the notification (text plus
  `info`/`warning`/`error`), the transition for the lifecycle to apply, and the
  kickoff message; a null notification means stay silent. Its host supplies
  `confirm(title, body)` — UI-backed and `hasUI`-guarded in the adapter — so
  the module owns the question's text and the adapter owns the asking. Goal
  prompts live beside it in `workflows-goal/goal-prompts.ts`:
  `goalPromptAddendum(goal)` owns the status→prompt decision (none for no
  goal, cleared, completed, or budget-limited; distinct instructions for
  active, paused, and blocked goals).

## Safety

- **Guardian** — the in-process model review of risky tool calls
  (`policy-permissions/`); verdicts land as `auto-review-verdict` entries. The
  verdict protocol (task composition, response interpretation, authorization
  decision, denial vocabulary) is data owned by the Guardian verdict protocol
  module; Guardian execution stays in `guardian-runner.ts`.
- **Guardian fallback** — direct user confirmation when a Guardian review cannot
  provide a usable outcome or its verdict cannot be retained. A failed review
  and failed verdict retention are distinct causes; the user's confirmation,
  not Guardian, authorizes the action.
- **Guardian evidence module** — the branch-aware module in
  `policy-permissions/guardian-evidence.ts` that builds the authorization
  evidence from the active Session context: every user message since the
  session start or the latest compaction, plus the assistant turns the newest
  three user messages answer, excluding the current tool-calling assistant.
  It carries explicit Skill-command provenance captured before expansion and
  builds a copied `GuardianReviewRequest` with the proposed action. The
  lifecycle sends that typed request through the adapters; the runner no longer
  receives a serialized evidence string.
- **Guardian review request** — the semantic snapshot built by
  `buildGuardianReviewRequest` in `guardian-evidence.ts`. It contains the
  conversation evidence, optional explicit Skill provenance, and an
  action with one title, an 8,000-character-bounded description and truncation
  flag, and ordered `GuardianTrigger` values. It has no wire-format version or
  snake-case fields; `guardian-verdict.ts` converts it to the Guardian protocol.
- **Guardian verdict protocol module** — the pure in-process module in
  `policy-permissions/guardian-verdict.ts` that owns one Guardian review's
  protocol: mapping `GuardianReviewRequest` to the schema-version-2 wire JSON
  and composed task prompt (untrusted-evidence framing over the proposed
  action), the classification tool contract (schema and constrained-sampling
  preference), strict response interpretation (tool-call arguments primary;
  malformed arguments never bypassed by a later prose response; exact
  whole-response JSON fallback; non-guardian calls, multiple calls,
  truncated/errored turns, and errored tool results fail closed), the
  deterministic authorization decision, and the fail-closed denial vocabulary.
  Guardian execution — isolated in-process AgentSession construction, prompt
  invocation and review locking, the unabortable-timeout unavailability latch,
  timeout and abort, usage and model attribution, and observability — stays in
  `guardian-runner.ts` and resolves the protocol at its seam.
- **Permission classification module** — the pure in-process module in
  `policy-permissions/permission-policy.ts` that classifies one tool call for
  the current mode into an ordered verdict: block decisions and interaction
  asks (user prompts, Guardian reviews) with per-site prompt titles, messages,
  denial records, and declined-reason policy (fixed text, or approval-derived
  with a site fallback). User-ask messages are final prompt text composed
  once by the module — body plus exactly one closing question (default
  "Proceed?", site questions like "Allow write?" where the site wording is
  preserved) — and resolvers pass them verbatim. Verdicts are precomputable
  from `(input, mode, cwd, execPolicy)` — the execpolicy no-UI fail-closed
  block stays classification-side — and are resolved in order by the
  Permission enforcement lifecycle, which short-circuits on the first
  denial.
- **Protected path** — a file whose change can run code later, hold
  credentials, or change how the agent is governed: `.git/`, git hook
  directories, project `.pi` settings files, `~/.pi/`, shell startup files,
  `~/.ssh`, tool configs such as `.npmrc`, `.vscode/`, and the permission
  system's own source. `policy-permissions/protected-paths.ts` owns the list,
  following symlinks. In auto-review a write to one is always a Guardian review
  (`protected-path` trigger) that quotes the change, even inside the workspace;
  shell commands count when a redirect or a file-changing command targets one.
  Network tools and `mcp__` tools are also reviewed in auto-review, with their
  input.
- **Permission enforcement lifecycle** — the deep in-process module in
  `policy-permissions/` that owns permission mode, verdict resolution
  (approval disposition, Guardian fallback, verdict persistence policy),
  prompted denials, one-shot retry approvals, and transient-approval state.
  It resolves asks without composing or editing ask prose — the Permission
  classification module owns that — and owns only resolution-outcome prose
  (the Guardian fallback prompts). Check ordering is data owned by the
  Permission classification module; Pi event capture, rendering, and concrete
  host calls stay outside.
- **Permission-mode registry** — the pure in-process vocabulary module in
  `policy-permissions/mode-registry.ts` that owns the `ApprovalMode` union, its
  canonical order, command aliases and input resolution, persisted-mode
  validation (exact canonical ids only), status-line labels, `/permissions`
  picker descriptions, per-mode system-prompt instructions (the read-only
  workspace/current-directory phrasing is a typed parameter the adapter
  computes), the per-mode approval disposition (`deny`/`allow`/`prompt` with its
  no-UI reason), and the full-access switch confirmation. `/permissions`, the
  Permission enforcement lifecycle, status display, the system-prompt builder,
  and Permission-mode persistence are adapters at its seam; prose composition
  stays adapter-side, and trigger-level classification stays in
  permission-policy.
