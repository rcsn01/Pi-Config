# Pi-Config state: `.pi/pi-config.json` and `~/.pi/agent/pi-config.json`

Each project tracks its own Pi-Config settings in a committed
`.pi/pi-config.json` at the project root. This file is **owned by the
Pi-Config extensions** — pi never parses, merges, or validates it (that is
`.pi/settings.json`'s job). Because it travels with the repo, it is only
honored for **trusted projects** (`ctx.isProjectTrusted()`); untrusted
projects ignore it. The `profile` key is the exception: it is read and written
regardless of trust.

## Schema

Namespaced and additive; readers ignore unknown keys.

```jsonc
{
  // Active Profile for this project. Written by `/profile`; honored regardless
  // of project trust (used when no session entry or handoff applies).
  "profile": "research",

  // Approval mode for this project. Written by `/permissions <mode>`.
  "permissions": {
    "mode": "read-only" // "read-only" | "default" | "auto-review" | "full-access"
  },

  // Execpolicy rules for this project. Written by `/execpolicy add` in trusted
  // projects. Rules require id, pattern, action, and reason. Optional — omit
  // the whole namespace when the global rules suffice.
  "execPolicy": {
    "rules": [
      { "id": "1", "pattern": "^pnpm test", "action": "allow", "reason": "project test runner" }
    ]
  }
}
```

## Global document: `~/.pi/agent/pi-config.json`

A second copy of the document lives in pi's agent directory
(`getAgentDir()`, so `PI_CODING_AGENT_DIR` moves it; `PI_CONFIG_GLOBAL_FILE`
overrides the path outright, which the test setup uses). It stays on this
machine: it is outside the repo and `scripts/link-global.sh` does not link
it. It is user-owned, so it is not trust-gated.

Only `profile` is read from it: the **global default profile**, used by
sessions in projects that declare no `profile` of their own.

```jsonc
{ "profile": "claude" }
```

`/profile` maintains it. After a successful switch or create (not Plan Mode's
own switches, and not without a UI):

- no global default yet → the new profile becomes it;
- the global default already is the new profile → nothing changes;
- a different global default → `/profile` asks whether to replace it.

Deleting the profile that is the global default removes the declaration, so
new sessions never bind to a missing file.

## Precedence

| Concern | Winner first |
| --- | --- |
| Profile | session entry → handoff → project `profile` → global `profile` → none |
| Approval mode | project `permissions.mode` → `"auto-review"` |
| Exec policy | global rules → project `execPolicy.rules` → global `defaultAction` (global always wins) |

Notes:

- The mode declaration is the source of truth for trusted projects: running
  `/permissions` writes it, so it shows up in `git status` and syncs with the
  repo. `full-access` in a committed file is visible in review — that is
  intentional; pi's project-trust gate is what keeps hostile repos from
  declaring it.
- The project document is the only mode store. Nothing is written into the
  repo when merely loading; the first `/permissions` change creates it.
- Untrusted projects ignore `.pi/pi-config.json` entirely. Their mode starts
  at `"auto-review"` and a `/permissions` change lasts for the session only.
- The project `profile` is the only persisted Profile marker. `/profile`
  writes it; `compaction.keepRecentTokens` is still projected into
  `.pi/settings.json` because pi reads it from there. The profile is not
  trust-gated: the Profile documents themselves live in the repo's
  `.pi/profiles/`, so a repo choosing among them grants nothing new.
- Exec policy: global rules are authoritative — a project rule only fires when
  no global rule matches, so a repo file can add coverage but never neutralize
  a global rule. The project layer is rules-only; `defaultAction` stays global.
  `/execpolicy add` writes the project layer in trusted projects and the
  global file otherwise; `rules` lists both layers with `p<n>`/`g<n>` ids;
  `remove` accepts the same ids (a bare numeric id means global).
- Writes are trust-gated in `_shared/pi-config.ts`: untrusted projects are
  read as "nothing declared" and never touch the file (the `profile` owner
  always passes `projectTrusted: true`). Mutation is a
  synchronous read-modify-write, atomic per call (temp file + rename) because
  it never interleaves in-process; concurrent writes from two processes
  remain unsupported. Sibling namespaces survive (e.g. saving the mode
  preserves `profile`).

## Code map

- `_shared/pi-config.ts` — path, trust probe, trust-gated reads
  (`readProjectDocument`), trust-gated mutation (`mutateProjectNamespace`,
  `mutateProjectDocument`) — the per-project trust gate and document
  mechanics live here.
- `_shared/profile-document.ts` → `readProjectProfile(cwd)` /
  `writeProjectProfile(cwd, name)` — validated `profile`.
- `config-profiles/profile-store.ts` — `/profile` switch/create/delete write
  the project `profile`.
- `_shared/command-policy.ts` — `loadExecPolicyLayers` / `loadExecPolicy` merge,
  `saveProjectExecPolicyRules(cwd, rules, projectTrusted)` write.
- `policy-permissions/mode-store.ts` — `permissions.mode` read/write
  (`ModePersistenceOptions.projectTrusted`).
- `_shared/session-profile-binding.ts` — resolves the project `profile`
  (any trust level), then the global `profile`.
- `_shared/pi-config.ts` → `globalPiConfigPath` / `readGlobalDocument` /
  `mutateGlobalDocument`; `_shared/profile-document.ts` →
  `readGlobalProfile()` / `writeGlobalProfile(name)`.
- `config-profiles/index.ts` — offers the global default after `/profile`
  switch/create and clears it when that profile is deleted.