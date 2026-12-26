# Subscription & Cloud Usage for Pi

A minimal extension that shows your usage limits in one place through `/usage`:

- **ChatGPT Codex** lists every Pi slot and shows remaining quota and reset times for slots with a linked Codex sign-in. Legacy Pi Codex slots use the quota check behind Codex's `/status` card.
- **Ollama Cloud** uses `GET https://ollama.com/api/balance`, signed with the Ed25519 key the Ollama app keeps at `~/.ollama/id_ed25519`. Session and weekly remaining percentages are converted to usage percentages; reset countdowns use the API's exact UTC timestamps. `/api/usage` is request-count history, not the quota source.

See the [official balance contract](https://docs.ollama.com/api/balance). Plans with session and weekly quotas return `included.session` and `included.weekly`, each with `remaining_percent` and `resets_at`. Credit-based plans return a different balance shape and are not supported by this session/weekly display. Purchased balances, request history, and account identifiers are not retained.

## Step 1: authentication

Each provider uses its existing local credential. Pi Codex request headers are exposed only to the in-memory usage callback; normalized usage snapshots are cached by an opaque account hash. Tokens, account IDs, headers, response bodies, and key material are never rendered or stored by this extension.

**Current ChatGPT login.** OpenAI does not expose a quota query for the credential from `/login openai`. To show quota for those slots, install `codex` and run `/usage codex setup` in Pi. In a separate terminal, copy just the short `bash …/link` command for each slot and sign into **the same ChatGPT account and workspace as the named Pi slot**. Finish one browser login before starting the next. You can also use `/usage codex setup <slot>` to set up one slot.

These commands let Codex create a private `CODEX_HOME` for each slot under `~/.codex/pi-usage-accounts/`. They do not change Pi's login or Codex's default login. `/usage` uses the [Codex app-server quota RPC](https://developers.openai.com/codex/app-server#6-rate-limits-chatgpt) and does not read the credential file, reuse the default Codex login, or make inference requests. The selected browser account determines whose quota you see. Pi can't verify it matches the slot. If you change the Pi login in a slot, set up its quota again. To unlink a slot, add `logout` to the end of its launcher command. You can always check quota in [ChatGPT usage settings](https://chatgpt.com/settings/usage).

**Codex slots.** `/usage` and `/usage codex` show every slot in `/codex list`, including the active slot, other saved slots, and empty slots. The command doesn't switch slots. Only slots with a legacy Codex account claim use the legacy quota endpoint. Empty and failed slots stay visible with a per-slot message. Select an empty slot and sign in with:

```text
/codex use <name>
/login openai
```

**Ollama** reads `~/.ollama/id_ed25519` (no environment override exists in the Ollama source), parses the unencrypted `openssh-key-v1` blob, and signs the challenge `GET,/api/balance?ts=<unix-seconds>` with `crypto.subtle`, sending `Authorization: Bearer <base64(ssh-ed25519 wire pubkey)>:<base64(signature)>` (a bare header is retried if Bearer is rejected). If the key is missing or rejected, sign in to the Ollama app (which creates the key) and link it at https://ollama.com/connect.

Run:

```text
/usage auth status            # list Pi Codex slots and inspect Ollama auth (no network)
/usage codex auth status      # list Codex slots only
/usage ollama auth status     # Ollama only
```

## Usage

```text
/usage               # show ChatGPT limits and any configured Ollama usage
/usage refresh       # refresh available quota data
/usage probe         # check supported quota interfaces and report failures
/usage auth status   # inspect authentication; omit missing Ollama (no network)
/usage codex setup [slot] # show isolated login commands for one or all saved Pi slots
/usage codex [...]   # limit any action to ChatGPT Codex
/usage ollama [...]  # limit any action to Ollama Cloud
```

Plain `/usage` omits Ollama when `~/.ollama/id_ed25519` is missing. This also applies to combined `refresh`, `probe`, and `auth status` commands. An existing but invalid or unreadable key remains visible for diagnosis. Explicit `/usage ollama` commands retain missing-key diagnostics.

With one linked login and one unlinked login, the output can look like this:

```text
ChatGPT Codex · Slot: personal (active)
Source: Codex login linked to this slot
5-hour session limit: [█████████████████░░░] 84% remaining · resets in 5h on 17 Aug
Weekly limit: [████████░░░░░░░░░░░░] 42% remaining · resets in 7d 4h on 24 Aug

ChatGPT Codex · Slot: work (saved)
Codex usage: unavailable
No quota login linked. Run /usage codex setup work.
```

Linked quota is fetched on demand and not cached. A slot missing a link or whose linked login fails does not hide quota for other slots.

With legacy credentials, `/usage` shows every Codex slot and, when its key exists, the Ollama block. A failing slot or provider is reported inline instead of hiding healthy results:

```text
ChatGPT Codex · Slot: default (active) · Plan: Pro
5-hour session limit: [███░░░░░░░░░░░░░░░░░] 16% used · resets in 5h on 17 Aug
Weekly limit: [████████████░░░░░░░░] 58% used · resets in 7d 4h on 24 Aug
Rate-limit reset credits: 1 available

ChatGPT Codex · Slot: work
This Codex credential could not be refreshed. Select the slot with `/codex use <name>` and run `/login openai`.

Ollama Cloud
Session usage: [███░░░░░░░░░░░░░░░░░] 16% used · resets in 40m on 17 Aug
Weekly usage: [█░░░░░░░░░░░░░░░░░░░] 3% used · resets in 6d 12h on 24 Aug
```

Usage bars use 20 boxes (5% each): solid boxes (`█`) for the filled share
and light-shade boxes (`░`) for the empty track. Linked Codex bars show the share remaining. Ollama and legacy Codex bars show the share used. Every reset label follows
the same `resets in X on <date>` style (`countdown.ts`): compact web-UI-style
countdowns (`40m`, `2h 45m`, `6d 12h`) plus the reset date (`24 Aug`), with
the instants coming from Codex's `resetsAt` and Ollama's `resets_at`.
Older Ollama quota snapshots retain their legacy computed reset fallbacks. At the
notify boundary the output stays plain text for portable TUI, RPC, print, and
JSON consumers. Usage data is available only through the user-run `/usage`
command, not as an LLM-facing tool. `stripAnsi()` in `style.ts` remains
available for legacy text.

- Codex semantics mirror Codex's own display: the 5-hour session window is the one labeled `5h` (primary, then secondary); the weekly window is the one Codex labels `weekly` (primary or secondary), falling back to the secondary window; reset times use `HH:MM` today, otherwise `HH:MM on %-d %b`; plan names are remapped like Codex's status card (Team → Business, Business → Enterprise, Pro Lite, Enterprise (Automation)).
- Ollama semantics follow `/api/balance`: `remaining_percent: 75` means 25% used. Each `resets_at` timestamp drives its countdown directly. The older `limits.session/weekly.usage` and proposed `session_usage/weekly_usage` shapes remain accepted for compatibility, with their previous reset fallbacks only when no exact timestamp exists.
- A snapshot older than 15 minutes is marked `(stale)`; a missing usage window is shown as unavailable.
- Legacy Codex usage is cached per account for 15 minutes. Duplicate slots for one account share a request but render as separate named blocks. `refresh` refreshes and updates the cache; diagnostic `probe` bypasses and does not update it.

The extension does not register agent-callable tools. Only the user-run `/usage` command can request subscription data. No raw response, account ID, user ID, email, cookie, access token, key material, or signature is persisted or returned.

## Scope

Kept: every Pi Codex slot's plan/5-hour session limit/weekly limit/reset credits, Ollama session/weekly usage, 15-minute staleness, per-account Codex and Ollama caches, cache-or-refresh, duplicate-account coalescing, and Ollama's Bearer→bare auth fallback.

Dropped: daily-token/workspace/skill/plugin analytics, credit events, 30-day history, spend control, Ollama activity cost/period and per-model breakdowns, credit-based plan balances, plan upgrades.
