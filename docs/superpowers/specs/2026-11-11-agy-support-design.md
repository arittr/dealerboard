# Antigravity (`agy`) Provider, Quota, and Scrollable Rail Design

## Problem

Dealerboard tracks ten coding-agent providers on the strip board and five quota providers on the right rail, but has no integration for Google Antigravity (`agy` CLI). Running `agy` directly in a terminal or inside Paseo currently produces:

- Zero session cards or native subagent trees (`invoke_subagent` / `swarm`) on the board.
- No Paseo overlay join (`~/.paseo/agents/` writes `"provider": "antigravity"` and wraps the conversation UUID inside a `"plugin:{...}"` `sessionId` string).
- No Antigravity quota visibility on the right rail, and no vertical overflow escape hatch in `.rail-quota-zone` once adding a sixth provider pushes the rail past the 2560×720 strip height budget.

## Goal

Add first-class `"agy"` support across the session board, Paseo overlay, local installer, and right-rail quota collector, and make the rail's quota zone vertically scrollable below `.rail-tokens` and `.rail-unread` when its contents overflow.

## Non-goals

- Decoding Antigravity 2.0's legacy desktop protobuf summary store (`~/.gemini/antigravity/agyhub_summaries_proto.pb`). `Antigravity.app` is retired on target machines; `agy` CLI (`~/.gemini/antigravity-cli/conversation_summaries.db`) and Paseo own titles.
- Non-Paseo terminal window focusing or `antigravity://` URL launching on card tap. Non-Paseo `agy` cards `flash` on tap like `pi`, `omp`, `grok`, and `qwen`; Paseo-backed `agy` cards deep-link via `paseo://`.
- Multi-account quota grouping for `"agy"` (Antigravity quota is single-ambient-reading via `codexbar`, like `kimi`, `zai`, and `qwen`).
- Refactoring `src/core/schema.ts` or `src/core/registry.ts` (covered separately by `2026-10-15-registry-schema-split-design.md`).

---

## Architecture & Component Design

### 1. Protocol & SQLite Schema (`v18`)

- **`src/protocol.ts`**:
  - Append `"agy"` to `PROVIDER_KEYS`.
  - Add optional `transcriptPath?: string | null` to `SubagentStart` and add a `SubagentObserved` variant (`provider`, `sessionId`, `parentSessionId`, `title`, `project`, `transcriptPath`, `model`, `observedAt`) so multi-step subagent turns can late-join or resume without resetting `status` to `idle`.
- **`src/core/schema.ts`**:
  - Bump `LATEST_SCHEMA_VERSION` from `17` to `18`.
  - Add `SCHEMA_VERSION_18 = 18` and `migrateToV18(db)` using the existing table-rebuild pattern (`v12` / `v13`) so `active_sessions.provider`'s `CHECK` constraint includes `'agy'`. Keep `ghostty_terminal_id` restricted to `provider = 'claude'`.

### 2. CLI Hook Ingestion & Observe-Only Stdout Contract

Antigravity's hook runner (`exa.hooks_pb.*HookResult`) requires command hooks to emit a JSON object on `stdout`; empty `stdout` fails hook unmarshaling, while `{}` unmarshals cleanly into every hook result message with all fields unset (no permission override on `PreToolUse`, no injected steps on `SessionStart` / `PreInvocation`, no block decision on `Stop`).

- **`src/core/cli.ts` (`runCli`)**:
  - When handling `dealerboard event agy`, always write `"{}\n"` to `dependencies.stdout` once before returning `0` on **every** exit path: normal apply/ignore, empty/invalid JSON, oversize `stdin`, origin/decode errors, and SQLite errors.
  - All other providers remain `stdout`-silent, and `stderr` remains silent across all `event <provider>` runs.

### 3. Managed Antigravity Plugin Installer

Antigravity auto-discovers and enables plugins under `~/.gemini/config/plugins/<name>/` when `plugin.json` and root-level `hooks.json` are present, without touching the user's `~/.gemini/config/hooks.json`.

- **Templates (`extensions/agy/plugin.json`, `extensions/agy/hooks.json`)**:
  - `plugin.json` declares `"name": "dealerboard"`, `"version": "1.0.0"`, `"description": "Managed Dealerboard lifecycle hooks for Antigravity"`, and `"keywords": ["dealerboard", "x-dealerboard-managed-v1"]` (passes `agy plugin validate` with zero warnings).
  - `hooks.json` registers a single top-level `"dealerboard"` hook group (`timeout: 5`) invoking `__DEALERBOARD_EXECUTABLE__ event agy` on:
    - Flat events: `SessionStart`, `PreInvocation`, `Stop`
    - Matcher-grouped events (`"matcher": "*"`): `PreToolUse`, `PostToolUse`
- **Installer (`scripts/agy-plugin-install.ts`, `scripts/install-local.ts`)**:
  - Mirrors `scripts/grok-hook-install.ts`:
    - If `~/.gemini` does not exist, return `"skipped-no-gemini-home"`.
    - Target `~/.gemini/config/plugins/dealerboard/{plugin.json,hooks.json}`.
    - Ownership rule: if `plugin.json` already exists without `"x-dealerboard-managed-v1"` in its `keywords` array, or if `hooks.json` exists alongside a missing `plugin.json`, return `"skipped-user-content"` without modifying either file.
    - Return `"unchanged"` when both rendered files already match byte-for-byte; otherwise write both via temp-file + `renameSync` at mode `0o600` (`plugin.json` written last so discovery sees a complete `hooks.json`).
  - `scripts/install-local.ts` invokes `installAgyPlugin` alongside `installShims` and `installGrokHook` after the LaunchAgent is live, and updates its completion summary and `docs/hook-configuration.md`.

### 4. Hook Decoding, Native Subagents, & Lease Cleanup

Antigravity hook payloads flatten `HookArgsCommon` onto camelCase `stdin` JSON:
- `hookEventName`: `"SessionStart" | "PreInvocation" | "PreToolUse" | "PostToolUse" | "PostInvocation" | "Stop"`
- `conversationId`: session UUID
- `cwd` (string) and `workspacePaths` (`string[]` fallback when `cwd` is absent/empty)
- `transcriptPath`: `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`
- `modelName`: model identifier or `"auto"` (`"auto"` normalizes to `null` so concrete models are never overwritten by the routing alias)
- `parentConversationId`: non-empty parent UUID when running inside an `invoke_subagent` or `swarm` worker; empty/absent for primary sessions
- `agentName`: subagent role/roster label when present
- Event-specific fields:
  - `PreToolUse` / `PostToolUse`: `toolCall: { id, name, args }` (`args` is never read or persisted — only `toolCall.name` is allowlisted)
  - `Stop`: `terminationReason` (`"NO_TOOL_CALL"`, `"ERROR"`, `"USER_CANCELED"`, `"MAX_INVOCATIONS"`, etc.) and `fullyIdle` (`boolean` — `false` while background tasks or child subagents remain active)

#### Mapping in `src/core/providers.ts` (`decodeNativeHook` for `provider === "agy"`)

1. **Primary sessions** (`parentConversationId` absent or `""`):
   - `SessionStart` → `[SessionStart]` (`origin` captured from process environment via `detectOrigin`, matching Claude/Codex).
   - `PreInvocation` → `[SessionObserved, Activity]` (serves as both late-join and turn-active signal; `PreInvocation` fires before each model step in a tool loop, and `applyStatusUpdate("working")` preserves `status_since` while `status` is already `"working"`).
   - `PreToolUse` → `[Attention]` when `toolCall.name === "ask_question"`, else `[Activity]`. *(Note: Antigravity has no `PermissionRequest` hook; Paseo's `requiresAttention` overlay covers Paseo-hosted approval prompts, while standalone CLI approval prompts stay `working` and decay into the quiet-elapsed indicator.)*
   - `PostToolUse` → `[Activity]` (clears `ask_question` waiting state).
   - `Stop`:
     - `terminationReason === "ERROR"` → `[BackgroundWorkCleared, StopFailure]` (`status = 'error'`, stamps `unread_since`).
     - `fullyIdle === false` → `[Activity, BackgroundWorkStarted]` (keeps the card `working` until reactive wakeup runs the follow-up invocation).
     - Otherwise (`fullyIdle !== false`) → `[BackgroundWorkCleared, Stop]` (`status = 'idle'`, stamps `unread_since` and `done_since`).

2. **Native subagents** (`parentConversationId` non-empty):
   - `SessionStart` → `[SubagentStart]` (`parentSessionId: parentConversationId`, `title: agentName ?? null`, `project`, `transcriptPath`, `model`).
   - `PreInvocation` → `[SubagentObserved, Activity]`.
   - `PreToolUse` → `[Attention]` when `toolCall.name === "ask_question"`, else `[Activity]`.
   - `PostToolUse` → `[Activity]`.
   - `Stop`:
     - `fullyIdle === false` → `[Activity]` (child stays visible while its own nested subagent or background task is still running).
     - `fullyIdle !== false` → `[SubagentStop]` (deletes the `displayOnly` child row once its work finishes; if the parent later resumes that subagent via `send_message`, its next `PreInvocation` re-registers it via `SubagentObserved`).

#### Registry & Liveness (`src/core/registry.ts`, `src/core/daemon.ts`)

- **`applySubagentStart` / `applySubagentObserved`**:
  - Store `transcript_path` on `SubagentStart` (`INSERT` and `UPDATE` columns).
  - `applySubagentObserved`: if no row exists for `(provider, sessionId)`, delegate to `applySubagentStart` (validating `isValidProspectiveParent`); if an existing child row already matches `parent_session_id`, backfill `COALESCE(?, title)`, `COALESCE(?, model)`, and `COALESCE(?, transcript_path)` without resetting `status` or `status_since`. Top-level rows (`parent_session_id IS NULL`) ignore `SubagentObserved`.
- **`listTitleTargets`**:
  - Widen `WHERE parent_session_id IS NULL OR provider = 'codex'` to `WHERE parent_session_id IS NULL OR provider IN ('codex', 'agy')` so active `agy` subagents also receive resolved titles and activity categories.
- **No-`SessionEnd` stale lease (`pruneStaleSessions`)**:
  - Antigravity has no `SessionEnd` hook. Include `"agy"` alongside `"zcode"` on the 1-hour stale lease (`ZCODE_STALE_SESSION_TTL_MS`, 60 minutes) in `pruneStaleSessions`. Unviewed results (`unread_since IS NOT NULL`) and live 24h view clocks (`viewed_since IS NOT NULL` on `done_since` / `error`) remain exempt, and Paseo-archived sessions delete immediately via `applyPaseo`.

### 5. Paseo Overlay Join (`src/core/paseo.ts`)

Paseo agent records (`~/.paseo/agents/<workspace>/<agentId>.json`) write `"provider": "antigravity"` and encode plugin-backed conversation IDs as:

```json
"sessionId": "plugin:{\"version\":1,\"data\":{\"conversationId\":\"<uuid>\"}}"
```

(mirrored at `persistence.metadata.pluginProviderPersistence.data.conversationId`).

- Add `["antigravity", "agy"]` to `PROVIDER_ALIASES`.
- In `sessionIdFrom(value, container)`:
  - If `section.sessionId` starts with `"plugin:"`, parse the trailing JSON object and extract `parsed.data.conversationId` when non-empty; return `null` (never the raw `"plugin:{...}"` wrapper) if malformed or missing `conversationId`.
  - When `container === "persistence"` and `section.sessionId` yields `null`, also check `section.metadata.pluginProviderPersistence.data.conversationId`.
- With those two normalizations, Paseo title authority, `requiresAttention`, `archivedAt`, missed-`Stop` completion repair, Paseo subagent lineage, and `paseo://` tap-to-open work identically to Claude, Codex, Pi, and OMP.

### 6. Session Facts Resolver (`src/core/titles.ts`)

All `agy` fact reads run asynchronously on the daemon's 2-second sweep, never block the heartbeat, never extend `updated_at` leases, and never persist prompts, paths, commands, queries, or URLs:

1. **Titles (`~/.gemini/antigravity-cli/conversation_summaries.db`)**:
   - Open `~/.gemini/antigravity-cli/conversation_summaries.db` in read-only mode (`new Database(path, { readonly: true })`, injected via `SessionFactsResolverDependencies` for hermetic tests) only when `agy` targets with missing/refreshable titles exist and the DB file's `(mtimeMs, size)` changed or a new `sessionId` appears.
   - Query `SELECT conversation_id, title FROM conversation_summaries WHERE conversation_id IN (...)` and close the short-lived read-only handle in `finally` so Dealerboard never holds locks against `agy` CLI writes. Bound non-empty titles to `MAX_TITLE_CODE_POINTS`.
2. **Activity categories (`transcript.jsonl` tail)**:
   - Reuse the 64 KiB tail reader (`TAIL_BYTES`) and `(mtimeMs, size)` stat cache on `target.transcriptPath`.
   - Scan `type === "PLANNER_RESPONSE"` lines newest-first; within `record.tool_calls` (array, newest-first), inspect `call.args` (object whose values in Antigravity transcripts are JSON-encoded strings, ignoring `"null"` and `'""'`) using a case-aware key map (`Path` / `TargetFile` / `AbsolutePath` / `file_path` / `path` → `"File"`, `CommandLine` / `command` → `"Command"`, `Query` / `SearchPath` / `Pattern` / `query` / `pattern` → `"Search"`, `Url` / `url` → `"Request"`), falling back to `"Tool"` whenever a valid `call.name` is present. Raw argument values never leave the classifier.
3. **Models**:
   - Hook events already supply `modelName` when concrete (`modelName !== "auto"`), and Paseo agent records supply `runtimeInfo.model` (or `transcript.jsonl` `<USER_SETTINGS_CHANGE>` / model fields if present). Add `"gemini-"` to `MODEL_LABEL_PREFIXES` in `app/src/provider-marks.ts` so model pills render concisely (e.g. `4-carbon-high`).

### 7. Quota Collection & Dual-Pool Window Mapping

- **Contract (`src/quota-snapshot.ts`)**:
  - Append `"agy"` to `QUOTA_PROVIDER_KEYS` (`["claude", "codex", "kimi", "zai", "qwen", "agy"]`). Schema version stays `3` (`providers` is already `Partial<Record<QuotaProviderKey, ProviderQuota>>`).
- **Collector & `launchd` `PATH` fix (`src/core/quota.ts`)**:
  - Add `agy: "antigravity"` to `CODEXBAR_PROVIDER_ARGS`.
  - In `spawnExec`, build `env` with `PATH` prepending `${homedir()}/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin` ahead of `process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"`. Under `launchd`, macOS omits `~/.local/bin` from `PATH`, which otherwise causes `codexbar usage --provider antigravity` to fail to locate `~/.local/bin/agy`.
- **Antigravity window normalization (`src/core/codexbar-usage.ts`)**:
  - `codexbar` reports two independent model-family pools for `"antigravity"` inside `usage.extraRateWindows` (`Gemini 5-hour`, `Gemini weekly`, `Claude/GPT 5-hour`, `Claude/GPT weekly`) while repeating the two 5-hour pools anonymously in `usage.primary` and `usage.secondary`.
  - When `provider === "antigravity"` and `rawExtras.length > 0`, skip `primary`/`secondary` selection (`session: null`, `weekly: null`) and publish the `rawExtras` directly as `extras` with compact normalized labels (`/\b5-hour\b/iu` → `"5h"`, `/\bweekly\b/iu` → `"wk"`, capped via `capQuotaExtraWindowLabel`) — yielding `"Gemini 5h"`, `"Gemini wk"`, `"Claude/GPT 5h"`, and `"Claude/GPT wk"` (all ≤13 code points, zero truncation).
  - Fallback: if `provider === "antigravity"` and `rawExtras.length === 0` (e.g. a minimal widget snapshot), fall back to `classifyCodexbarWindows(windows)` so `primary`/`secondary` still produce a valid reading.

### 8. Strip UI, Brand Mark, Routing, & Scrollable Quota Rail

- **Brand mark & palette (`app/src/provider-marks.ts`, `app/styles.css`, `THIRD_PARTY_NOTICES.md`)**:
  - Add `agy: "A"` to `PROVIDER_LETTERS` in `app/src/provider-marks.ts` and `PROVIDER_CHIP_LETTERS` in `app/src/rail.ts`.
  - Add `agy: "AGY"` to `PROVIDER_LABELS` in `app/src/rail.ts` and `app/src/quota-details.ts`.
  - Vendor `ANTIGRAVITY_ICON` from `lobehub/lobe-icons@63c800e` (`packages/static-svg/icons/antigravity.svg`, MIT, `viewBox: "0 0 24 24"`, `fillRule: "evenodd"`) into `PROVIDER_ICONS.agy` and `QUOTA_PROVIDER_ICONS.agy`, and record the file under the existing Lobe Icons MIT section in `THIRD_PARTY_NOTICES.md`.
  - Assign `#818cf8` (Indigo 400 — distinct from Kimi `#3b82f6`, Codex `#d946ef`, and status cyan/amber/coral/green) to `.chip[data-provider="agy"]`, `.quota-chip[data-provider="agy"]`, and `.rail-quota[data-provider="agy"]` (`--quota-provider-color: #818cf8`).
- **Tap routing (`app/src/routing.ts`)**:
  - No special-case branch needed: `routeForSession` already routes any `originKind === "paseo"` primary/Paseo-subagent with `originRef` to `{ kind: "paseo", agentId }`, `displayOnly` native subagents to `{ kind: "none" }`, and all other non-Claude/non-Evener cards to `{ kind: "flash" }`. Add explicit unit coverage for `agy` in `test/strip-routing.test.ts`.
- **Scrollable `.rail-quota-zone` (`app/styles.css`, `app/src/rail.ts`)**:
  - In `app/styles.css`:
    - `#rail`: replace `justify-content: space-between` with `justify-content: flex-start; min-height: 0; overflow: hidden;` so `#rail` never expands past the `100vh` grid row.
    - `.rail-tokens` and `.rail-unread`: add `flex-shrink: 0` so the token chart/rates and unread/health row remain pinned at the top of the rail.
    - `.rail-quota-zone`: keep `flex: 1; min-height: 0;` and add `overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; scrollbar-width: none;` plus `.rail-quota-zone::-webkit-scrollbar { display: none; }` so vertical wheel and touch pans scroll the quota stack without stealing horizontal meter width or triggering document overscroll.
  - In `app/src/rail.ts` (`renderRail`):
    - Before `root.replaceChildren(...sections)`, read `const previousScrollTop = root.querySelector<HTMLElement>(".rail-quota-zone")?.scrollTop ?? 0;`, replace children, and restore `zone.scrollTop = previousScrollTop` so minute-rollover and quota-refresh rebuilds never jump a scrolled rail back to the top.

---

## Error Handling & Privacy Invariants

1. **Observe-only fail-open hooks**: `dealerboard event agy` always prints `{}\n` and exits `0` within its 5s hook timeout; `stderr` is empty; Antigravity tool execution, permission prompts, and stop decisions are never blocked or altered.
2. **Strict field allowlisting**: `lastUserInput`, `toolCall.args`, `error`, `oauth_creds.json`, account emails, and raw `codexbar` / `agy` output are never read into registry columns, snapshots, or diagnostic logs.
3. **Read-only foreign DB access**: `conversation_summaries.db` opens `{ readonly: true }` and closes per sweep; missing/locked/corrupt SQLite or transcript files degrade silently to `null` facts without affecting daemon health.

---

## Files and Boundaries

- **Contracts & Core**:
  - `src/protocol.ts` — `"agy"` provider key, `SubagentStart.transcriptPath`, `SubagentObserved`.
  - `src/core/schema.ts` — `LATEST_SCHEMA_VERSION = 18`, `migrateToV18`.
  - `src/core/cli.ts` — `{}\n` `stdout` guarantee on `dealerboard event agy`.
  - `src/core/providers.ts` — `agy` hook decoding for primary and native-subagent lifecycles.
  - `src/core/registry.ts` — `applySubagentObserved`, `SubagentStart` `transcript_path`, `listTitleTargets` (`'agy'`), `pruneStaleSessions` 1h lease for `'agy'`.
  - `src/core/paseo.ts` — `["antigravity", "agy"]` alias and `"plugin:{...}"` `conversationId` extraction.
  - `src/core/titles.ts` — `conversation_summaries.db` read-only title query and `transcript.jsonl` `PLANNER_RESPONSE` activity classification.
  - `src/quota-snapshot.ts` — `"agy"` in `QUOTA_PROVIDER_KEYS`.
  - `src/core/quota.ts` — `CODEXBAR_PROVIDER_ARGS.agy = "antigravity"`, `spawnExec` `PATH` augmentation (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`).
  - `src/core/codexbar-usage.ts` — Antigravity 4-window deduplication and compact `5h` / `wk` tag normalization.
- **Extensions & Installer**:
  - `extensions/agy/plugin.json`, `extensions/agy/hooks.json` — managed Antigravity plugin templates.
  - `scripts/agy-plugin-install.ts`, `scripts/install-local.ts` — atomic managed plugin installer and install summary.
- **Strip App & Docs**:
  - `app/src/provider-marks.ts` — `agy` letter, `"gemini-"` model prefix, `ANTIGRAVITY_ICON`.
  - `app/src/rail.ts`, `app/src/quota-details.ts`, `app/styles.css` — `agy` quota labels/colors and scrollable `.rail-quota-zone` with `scrollTop` preservation.
  - `docs/hook-configuration.md`, `README.md`, `THIRD_PARTY_NOTICES.md`.

---

## Testing & Verification

1. **Protocol & Schema (`test/protocol.test.ts`, `test/schema.test.ts`)**:
   - `"agy"` accepted in `SessionSnapshotV2`, `RegistryEvent` (`SubagentObserved`, `SubagentStart`), and `QuotaSnapshot`.
   - `v17 → v18` migration preserves existing rows across all prior providers and accepts `provider = 'agy'` while still rejecting unknown providers and non-Claude `ghostty_terminal_id`.
2. **CLI & Plugin Installer (`test/cli.test.ts`, `test/agy-plugin-install.test.ts`)**:
   - `dealerboard event agy` emits exact `"{}\n"` on `stdout` and `""` on `stderr` across applied events, ignored events, invalid JSON, oversize `stdin`, and simulated DB throws; other providers emit `""` on `stdout`.
   - `installAgyPlugin` covers `skipped-no-gemini-home`, `installed`, `unchanged`, and `skipped-user-content` (both unmanaged `plugin.json` and pre-existing `hooks.json` without marker), plus `agy plugin validate` compatibility.
3. **Hook Lifecycle, Subagents, & Lease (`test/providers.test.ts`, `test/registry.test.ts`)**:
   - Primary `SessionStart`, `PreInvocation` late-join and multi-step `status_since` stability, `PreToolUse` `ask_question` → `waiting` and `PostToolUse` → `working`, `Stop` (`fullyIdle: false` stays `working`, `fullyIdle: true` settles `idle` + unread/done, `terminationReason: "ERROR"` → `error` + unread).
   - Native subagents (`parentConversationId` + `agentName`): `SessionStart` / `PreInvocation` registers child under parent, multi-step `PreInvocation` preserves `status_since`, `Stop` (`fullyIdle: false`) retains child, `Stop` (`fullyIdle: true`) removes child, subsequent `PreInvocation` (`send_message` resume) re-registers child.
   - `pruneStaleSessions` expires idle/abandoned `agy` rows at the 1h cutoff while preserving unviewed results and live view clocks.
4. **Paseo & Facts (`test/paseo.test.ts`, `test/titles.test.ts`)**:
   - `paseo.ts` maps `"provider": "antigravity"` → `"agy"`, unwraps `"plugin:{\"version\":1,\"data\":{\"conversationId\":\"...\"}}"`, falls back to `persistence.metadata.pluginProviderPersistence.data.conversationId`, and rejects malformed `"plugin:..."` strings cleanly.
   - `titles.ts` resolves titles from a temporary SQLite `conversation_summaries.db` (opened read-only) and classifies `PLANNER_RESPONSE` `tool_calls` into `"File"`, `"Command"`, `"Search"`, `"Request"`, and `"Tool"` without leaking argument values.
5. **Quota & Scrollable Rail (`test/quota-codexbar.test.ts`, `test/quota.test.ts`, `test/strip-rail.test.ts`, `test/strip-provider-marks.test.ts`, `test/strip-routing.test.ts`)**:
   - `parseCodexbarUsage` for `"antigravity"` produces the 4 deduplicated `extras` (`Gemini 5h`, `Gemini wk`, `Claude/GPT 5h`, `Claude/GPT wk`) with `session: null, weekly: null`, and falls back to `primary`/`secondary` when `extraRateWindows` is empty.
   - `quota.ts` passes `~/.local/bin` in spawned `PATH` and polls `agy` (`--provider antigravity`).
   - `renderRail` renders the `AGY` quota panel, preserves `.rail-quota-zone`'s `scrollTop` across rebuilds, and `quota-details` opens all 4 Antigravity windows cleanly.
   - Full repository gate: `bun run check` passes.
