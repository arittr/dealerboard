# Antigravity (`agy`) Provider, Quota, and Scrollable Rail Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add first-class Google Antigravity (`"agy"`) session tracking, native/nested subagent projection, Paseo `"antigravity"` overlay joining, managed plugin installation, right-rail dual-pool quota collection via `codexbar`, and vertical scrolling in `.rail-quota-zone`.

**Architecture:** `"agy"` joins `PROVIDER_KEYS` (SQLite schema `v18`) and ingests Antigravity's observe-only command hooks (`"{}\n"` on `stdout`) installed as a managed plugin at `~/.gemini/config/plugins/dealerboard/`. Primary sessions, native subagents (`invoke_subagent` / `swarm`), Paseo `"antigravity"` records (`plugin:{...}` conversation IDs + `runtimeInfo.model`), WAL-mode `conversation_summaries.db` titles, and `transcript.jsonl` activity categories converge on `active_sessions`. On the right rail, `"agy"` joins `QUOTA_PROVIDER_KEYS` (`codexbar --provider antigravity` with `launchd`-safe `~/.local/bin` `PATH` and 4-window `Gemini` / `Claude/GPT` deduplication), and `.rail-quota-zone` scrolls vertically in place without detaching its DOM node across rebuilds.

**Tech Stack:** Bun (`1.3.14`), TypeScript (`strict`), `bun:sqlite`, `bun:test`, Biome, HTML/CSS/SVG strip frontend (Tauri WebKit target at `2560×720`).

---

## File Structure & Boundaries

- **Contracts & SQLite Schema**:
  - `src/protocol.ts` — Add `"agy"` to `PROVIDER_KEYS`, optional `transcriptPath` & `fallbackParentSessionId` on `SubagentStart`, and `SubagentObserved` to `RegistryEvent`.
  - `src/core/schema.ts` — Bump `LATEST_SCHEMA_VERSION` to `18` and add `migrateToV18` widening `active_sessions.provider`'s `CHECK` constraint while preserving all `v17` columns (`viewed_since`, `ended_at`).
- **CLI & Managed Plugin Installer**:
  - `src/core/cli.ts` — Emit `"{}\n"` on `stdout` on every exit path of `dealerboard event agy`; pass `agyDatabasePath` into `createSessionFactsResolver` in `runDaemon`.
  - `extensions/agy/plugin.json`, `extensions/agy/hooks.json` — Managed Antigravity plugin manifest and quoted hook definitions.
  - `scripts/agy-plugin-install.ts`, `scripts/install-local.ts` — Atomic managed plugin installer (`x-dealerboard-managed-v1` ownership guard, JSON-escaped executable path) and local install wiring.
- **Hooks, Registry, Paseo, & Facts**:
  - `src/core/providers.ts` — Decode `agy` primary and native/nested subagent hook payloads (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`).
  - `src/core/registry.ts` — `applySubagentStart` (`transcript_path` + `fallbackParentSessionId`), difference-guarded `applySubagentObserved`, nested-descendant-safe `applySubagentStop`, `listTitleTargets` (`'agy'` + `isSubagent`), `syncPaseoStates` `model` backfill, and 1-hour stale lease for `'agy'` in `pruneStaleSessions`.
  - `src/core/paseo.ts` — Map `"antigravity"` → `"agy"`, unwrap `"plugin:{...}"` `conversationId` strings, and extract `runtimeInfo.model`.
  - `src/core/titles.ts` — Read WAL-mode `conversation_summaries.db` per pass in read-only mode and classify `transcript.jsonl` `PLANNER_RESPONSE` `tool_calls` into privacy-safe activity categories.
- **Quota & Strip UI**:
  - `src/quota-snapshot.ts` — Append `"agy"` to `QUOTA_PROVIDER_KEYS`.
  - `src/core/quota.ts` — Map `agy: "antigravity"` in `CODEXBAR_PROVIDER_ARGS` and prepend `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin` in `spawnExec` `PATH`.
  - `src/core/codexbar-usage.ts` — Deduplicate Antigravity's 4 named `extraRateWindows` (`Gemini 5h`, `Gemini wk`, `Claude/GPT 5h`, `Claude/GPT wk`) and preserve both 5h pools on widget fallback.
  - `app/src/provider-marks.ts`, `app/src/routing.ts`, `app/src/rail.ts`, `app/src/quota-details.ts`, `app/styles.css`, `test/support/fake-dom.ts` — `ANTIGRAVITY_ICON`, `"gemini-"` model prefix, `"agy"` flash/Paseo routing, `AGY` rail labels/Indigo `#818cf8` styling, widened `.quota-single-reading .quota-tag`, and in-place scrollable `.rail-quota-zone`.
  - `THIRD_PARTY_NOTICES.md`, `docs/hook-configuration.md`, `README.md` — Attribution and operator docs.

> **Pre-commit note:** `lefthook` runs Biome and `bun run typecheck` on every commit. Tasks 1 and 7 bundle the exhaustive `Provider` and `QuotaProviderKey` consumers respectively so every task commits cleanly with zero broken intermediate states. Do **not** stage or touch untracked `docs/superpowers/specs/2026-10-15-registry-schema-split-design.md`.

---

### Task 1: `"agy"` Provider Contract, Schema `v18`, Brand Mark, & Tap Routing

**Files:**
- Modify: `src/protocol.ts:8-99`
- Modify: `src/core/schema.ts:15-20`, `src/core/schema.ts:530-565`, `src/core/schema.ts:705-740`, `src/core/schema.ts:850-873`
- Modify: `app/src/provider-marks.ts:14-28`, `app/src/provider-marks.ts:160-173`
- Modify: `app/src/routing.ts:34-42`
- Modify: `app/styles.css:581-587`
- Modify: `THIRD_PARTY_NOTICES.md:10-25`
- Test: `test/protocol.test.ts`, `test/schema.test.ts`, `test/strip-provider-marks.test.ts`, `test/strip-routing.test.ts`

- [ ] **Step 1: Write failing tests across protocol, schema, provider marks, and routing**

Append `"agy"` coverage in `test/protocol.test.ts` (update the provider `test.each` around line 517 to include `"agy"`):

```ts
  test.each(["pi", "omp", "zcode", "deepseek", "grok", "qwen", "evener", "agy"] as const)(
```

In `test/schema.test.ts`, update `expect(LATEST_SCHEMA_VERSION).toBe(17)` assertions to `18` and add a `v17 → v18` migration test at the bottom of the `initializeDatabase` suite:

```ts
  test("migrates a v17 database to v18 preserving viewed_since and ended_at and accepting agy", () => {
    const dir = makeTempDir();
    const paths = pathsIn(dir);
    mkdirSync(dirname(paths.database), { recursive: true });
    const seed = new Database(paths.database, { create: true, readwrite: true });
    try {
      // Initialize via v17 shape before running v18 rebuild: build a v17 table directly.
      seed.exec(`
        CREATE TABLE active_sessions (
          provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'kimi', 'pi', 'omp', 'zcode', 'deepseek', 'grok', 'qwen', 'evener')),
          session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 256),
          parent_session_id TEXT CHECK (parent_session_id IS NULL OR length(parent_session_id) BETWEEN 1 AND 256),
          status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'waiting', 'error')),
          title TEXT CHECK (title IS NULL OR length(title) <= 256),
          project TEXT CHECK (project IS NULL OR length(project) <= 256),
          logical_slot INTEGER,
          opened_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          ghostty_terminal_id TEXT CHECK (ghostty_terminal_id IS NULL OR (provider = 'claude' AND parent_session_id IS NULL AND length(ghostty_terminal_id) BETWEEN 1 AND 256)),
          background_outstanding INTEGER NOT NULL DEFAULT 0 CHECK (background_outstanding IN (0, 1)),
          transcript_path TEXT CHECK (transcript_path IS NULL OR length(transcript_path) BETWEEN 1 AND 256),
          model TEXT CHECK (model IS NULL OR length(model) BETWEEN 1 AND 256),
          origin_kind TEXT CHECK (origin_kind IS NULL OR origin_kind IN ('paseo', 'terminal', 'roborev')),
          origin_ref TEXT CHECK (origin_ref IS NULL OR length(origin_ref) BETWEEN 1 AND 256),
          origin_subagent INTEGER NOT NULL DEFAULT 0 CHECK (origin_subagent IN (0, 1)),
          unread_since TEXT,
          acked_at TEXT,
          status_since TEXT,
          origin_parent_ref TEXT CHECK (origin_parent_ref IS NULL OR length(origin_parent_ref) BETWEEN 1 AND 256),
          activity_line TEXT CHECK (activity_line IS NULL OR length(activity_line) BETWEEN 1 AND 64),
          done_since TEXT,
          viewed_since TEXT,
          ended_at TEXT,
          PRIMARY KEY (provider, session_id),
          FOREIGN KEY (provider, parent_session_id) REFERENCES active_sessions(provider, session_id) ON DELETE CASCADE,
          CHECK ((parent_session_id IS NULL AND logical_slot IS NOT NULL AND logical_slot > 0) OR (parent_session_id IS NOT NULL AND logical_slot IS NULL))
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX active_sessions_unique_slot ON active_sessions(logical_slot) WHERE logical_slot IS NOT NULL;
        INSERT INTO active_sessions (
          provider, session_id, parent_session_id, status, title, project, logical_slot,
          opened_at, updated_at, viewed_since, ended_at, done_since
        ) VALUES (
          'claude', 'c-v17', NULL, 'idle', 'Kept', 'proj', 1,
          '2026-11-11T00:00:00.000Z', '2026-11-11T00:01:00.000Z',
          '2026-11-11T00:02:00.000Z', '2026-11-11T00:03:00.000Z', '2026-11-11T00:01:00.000Z'
        );
        PRAGMA user_version = 17;
      `);
    } finally {
      seed.close();
    }

    initializeDatabase(paths);
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      const kept = db
        .query("SELECT viewed_since, ended_at FROM active_sessions WHERE provider = 'claude' AND session_id = 'c-v17'")
        .get() as { viewed_since: string | null; ended_at: string | null };
      expect(kept).toEqual({
        viewed_since: "2026-11-11T00:02:00.000Z",
        ended_at: "2026-11-11T00:03:00.000Z",
      });
      db.run(
        `INSERT INTO active_sessions (provider, session_id, parent_session_id, status, logical_slot, opened_at, updated_at)
         VALUES ('agy', 'agy-1', NULL, 'working', 2, '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
      );
      expect(() =>
        db.run(
          `INSERT INTO active_sessions (provider, session_id, parent_session_id, status, logical_slot, opened_at, updated_at, ghostty_terminal_id)
           VALUES ('agy', 'agy-bad', NULL, 'working', 3, '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z', 'term-1')`,
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });
```

In `test/strip-provider-marks.test.ts`, add `expect(modelLabel("gemini-3.1-pro", 10)).toBe("3.1-pro");` to `"strips one known vendor prefix"` and add `agy: "A"` to `PROVIDER_LETTERS`.

In `test/strip-routing.test.ts`, include `"agy"` in the flash-routing provider list (`["pi", "omp", "zcode", "deepseek", "grok", "qwen", "agy"] as const`) and assert a Paseo-backed `"agy"` session routes to `{ kind: "paseo", agentId: "ag-agy" }`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `bun test test/protocol.test.ts test/schema.test.ts test/strip-provider-marks.test.ts test/strip-routing.test.ts`
Expected: FAIL (`"agy"` not in `PROVIDER_KEYS`, `LATEST_SCHEMA_VERSION` is `17`, `modelLabel("gemini-3.1-pro", 10)` not stripped).

- [ ] **Step 3: Implement protocol, schema `v18`, provider mark, and routing changes**

In `src/protocol.ts`:

```ts
export const PROVIDER_KEYS = [
  "claude",
  "codex",
  "kimi",
  "pi",
  "omp",
  "zcode",
  "deepseek",
  "grok",
  "qwen",
  "evener",
  "agy",
] as const;
```

And update `SubagentStart` / add `SubagentObserved` in `RegistryEvent` (`src/protocol.ts`):

```ts
  | {
      kind: "SubagentStart";
      provider: Provider;
      sessionId: string;
      parentSessionId: string;
      fallbackParentSessionId?: string | null;
      title: string | null;
      project: string | null;
      transcriptPath?: string | null;
      model: string | null;
      observedAt: string;
    }
  | {
      kind: "SubagentObserved";
      provider: Provider;
      sessionId: string;
      parentSessionId: string;
      fallbackParentSessionId?: string | null;
      title: string | null;
      project: string | null;
      transcriptPath: string | null;
      model: string | null;
      observedAt: string;
    }
```

In `src/core/schema.ts`, bump `LATEST_SCHEMA_VERSION = 18` and add `SCHEMA_VERSION_18` + `migrateToV18(db)` (mirroring `migrateToV16` at lines 450-528 and 705-735, copying all 24 columns including `viewed_since` and `ended_at` from `active_sessions_v17_archived` and widening `provider IN ('claude', 'codex', 'kimi', 'pi', 'omp', 'zcode', 'deepseek', 'grok', 'qwen', 'evener', 'agy')`), invoked behind `if (version < 18) { migrateToV18(db); }` at the end of `initializeDatabase`.

In `app/src/provider-marks.ts`:
- Add `"gemini-"` to `MODEL_LABEL_PREFIXES`:
  `const MODEL_LABEL_PREFIXES = ["claude-", "gpt-", "zai/", "openai/", "grok-", "gemini-"];`
- Add `agy: "A"` to `PROVIDER_LETTERS`.
- Add `ANTIGRAVITY_ICON` (`lobehub/lobe-icons@63c800e`, `packages/static-svg/icons/antigravity.svg`, MIT) and wire `agy: ANTIGRAVITY_ICON` into `PROVIDER_ICONS`:

```ts
/**
 * Lobe Icons (lobehub/lobe-icons@63c800e, packages/static-svg/icons/antigravity.svg, MIT).
 */
const ANTIGRAVITY_ICON: ProviderIcon = {
  viewBox: "0 0 24 24",
  fillRule: "evenodd",
  paths: [
    "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z",
  ],
};
```

In `app/src/routing.ts`, add `case "agy":` alongside `case "qwen":`:

```ts
    case "grok":
    case "qwen":
    case "agy":
      return { kind: "flash" };
```

In `app/styles.css`, add `.chip[data-provider="agy"]`:

```css
.chip[data-provider="agy"] {
  color: #818cf8;
}
```

In `THIRD_PARTY_NOTICES.md`, add `Antigravity` to the Trademarks list and record `lobehub/lobe-icons@63c800e` (`packages/static-svg/icons/antigravity.svg`, MIT) in the Sources table.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run: `bun test test/protocol.test.ts test/schema.test.ts test/strip-provider-marks.test.ts test/strip-routing.test.ts && bun run typecheck`
Expected: PASS (`0` errors).

- [ ] **Step 5: Commit**

```bash
git add src/protocol.ts src/core/schema.ts app/src/provider-marks.ts app/src/routing.ts app/styles.css THIRD_PARTY_NOTICES.md test/protocol.test.ts test/schema.test.ts test/strip-provider-marks.test.ts test/strip-routing.test.ts
git commit -m "feat(protocol,schema): add agy provider key, v18 migration, mark, and routing"
```

---

### Task 2: Observe-Only `dealerboard event agy` Stdout Contract (`"{}\n"`)

**Files:**
- Modify: `src/core/cli.ts:220-340`
- Test: `test/cli.test.ts`

- [ ] **Step 1: Write failing CLI tests for `dealerboard event agy` stdout guarantee**

In `test/cli.test.ts`, update any existing `event <provider>` silent-stdout list if needed and add a dedicated `describe("event agy observe-only stdout contract", ...)` block testing:
1. Valid JSON object decoded to zero events → exits `0`, `stdout === "{}\n"`, `stderr === ""`.
2. Malformed JSON (`"{not-json"`) → exits `0`, `stdout === "{}\n"`, `stderr === ""`, diagnostic `invalid_input`.
3. Oversize `stdin` (`"x".repeat(70_000)`) → exits `0`, `stdout === "{}\n"`, `stderr === ""`, diagnostic `payload_too_large`.
4. Extra CLI args (`["event", "agy", "extra"]`) → exits `0`, `stdout === "{}\n"`, `stderr === ""`.
5. `openDatabase` throwing an unexpected error → exits `0`, `stdout === "{}\n"`, `stderr === ""`, diagnostic `internal_error`.
6. `dealerboard event claude` with `{}` → `stdout === ""` (unchanged for all non-`agy` providers).

```ts
describe("event agy observe-only stdout contract", () => {
  test("emits exact {}\\n on stdout and empty stderr across every exit path", async () => {
    const dir = makeTempDir();
    const paths = pathsIn(dir);
    initializeDatabase(paths);

    for (const [args, stdinText] of [
      [["event", "agy"], "{}"],
      [["event", "agy"], "{bad-json"],
      [["event", "agy"], JSON.stringify("not-an-object")],
      [["event", "agy"], "x".repeat(70_000)],
      [["event", "agy", "extra"], "{}"],
    ] as const) {
      let out = "";
      let err = "";
      const code = await runCli(args, {
        paths,
        stdin: streamOf(stdinText),
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          err += chunk;
        },
      });
      expect(code).toBe(0);
      expect(out).toBe("{}\n");
      expect(err).toBe("");
    }

    let dbFailOut = "";
    const dbFailCode = await runCli(["event", "agy"], {
      paths: pathsIn(makeTempDir()), // uninitialized missing DB
      stdin: streamOf(
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: "conv-1",
        }),
      ),
      stdout: (chunk) => {
        dbFailOut += chunk;
      },
    });
    expect(dbFailCode).toBe(0);
    expect(dbFailOut).toBe("{}\n");
  });
});
```

- [ ] **Step 2: Run `test/cli.test.ts` to verify the new test fails**

Run: `bun test test/cli.test.ts`
Expected: FAIL (`out` is `""`, expected `"{}\n"`).

- [ ] **Step 3: Implement the `event agy` `finally` stdout guard in `src/core/cli.ts`**

In `src/core/cli.ts`, wrap the `command === "event"` branch after checking `providerArg === "agy"` so a `try { ... } finally { if (providerArg === "agy") { deps.stdout("{}\n"); } }` block guarantees `"{}\n"` is written to `deps.stdout` exactly once on every return path of `dealerboard event agy` while leaving all other providers untouched:

```ts
  if (command === "event") {
    const providerArg = args[0];
    const emitAgyHookResult = providerArg === "agy";
    try {
      if (!isProvider(providerArg)) {
        report({
          code: "unknown_provider",
          ...(providerArg !== undefined ? { provider: boundString(providerArg) } : {}),
        });
        return 0;
      }
      // ... existing event body unchanged ...
    } finally {
      if (emitAgyHookResult) {
        deps.stdout("{}\n");
      }
    }
  }
```

- [ ] **Step 4: Run `test/cli.test.ts` and typecheck to verify they pass**

Run: `bun test test/cli.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/cli.ts test/cli.test.ts
git commit -m "feat(cli): emit empty JSON hook result on dealerboard event agy"
```

---

### Task 3: Managed Antigravity Plugin Templates & Installer

**Files:**
- Create: `extensions/agy/plugin.json`
- Create: `extensions/agy/hooks.json`
- Create: `scripts/agy-plugin-install.ts`
- Modify: `scripts/install-local.ts:20-55`, `scripts/install-local.ts:150-175`, `scripts/install-local.ts:253-276`
- Create: `test/agy-plugin-install.test.ts`

- [ ] **Step 1: Write failing tests in `test/agy-plugin-install.test.ts`**

Create `test/agy-plugin-install.test.ts` covering:
1. `skipped-no-gemini-home` when `~/.gemini` does not exist (creates no directories).
2. `installed` when `~/.gemini` exists: writes `~/.gemini/config/plugins/dealerboard/plugin.json` and `hooks.json` with mode `0o600`, quotes the executable path cleanly when `executable` contains spaces (`/Users/test/Library/Application Support/com.drewritter.dealerboard/bin/dealerboard`), and produces valid JSON where every command equals `"\"/Users/test/Library/Application Support/com.drewritter.dealerboard/bin/dealerboard\" event agy"`.
3. `unchanged` on a second identical run.
4. `installed` (updates in place) when `executable` changes on an existing managed install.
5. `skipped-user-content` when `plugin.json` lacks `"x-dealerboard-managed-v1"` in `keywords`, OR when `hooks.json` already exists without `plugin.json` — leaving existing files untouched.
6. Throws when templates omit the managed keyword or `__DEALERBOARD_EXECUTABLE__`.
7. Validates the rendered plugin directory with `agy plugin validate` when `Bun.which("agy")` is present.

```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_PLUGIN_MANAGED_KEYWORD,
  installAgyPlugin,
  isManagedAgyPluginManifest,
} from "../scripts/agy-plugin-install";

const REPO_ROOT = join(import.meta.dir, "..");
const PLUGIN_TEMPLATE = () => readFileSync(join(REPO_ROOT, "extensions/agy/plugin.json"), "utf8");
const HOOKS_TEMPLATE = () => readFileSync(join(REPO_ROOT, "extensions/agy/hooks.json"), "utf8");
const EXEC_WITH_SPACES = "/Users/example/Library/Application Support/com.drewritter.dealerboard/bin/dealerboard";

describe("installAgyPlugin", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "dealerboard-agy-plugin-"));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("skips when ~/.gemini does not exist", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-no-gemini-home");
    expect(existsSync(geminiRoot)).toBe(false);
  });

  test("installs 0600 plugin.json and hooks.json with quoted executable path and reports unchanged on repeat", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    mkdirSync(geminiRoot, { recursive: true });
    const first = installAgyPlugin({
      geminiRoot,
      pluginTemplate: PLUGIN_TEMPLATE(),
      hooksTemplate: HOOKS_TEMPLATE(),
      executable: EXEC_WITH_SPACES,
    });
    expect(first).toBe("installed");

    const pluginDir = join(geminiRoot, "config", "plugins", "dealerboard");
    const pluginJsonPath = join(pluginDir, "plugin.json");
    const hooksJsonPath = join(pluginDir, "hooks.json");
    expect(statSync(pluginJsonPath).mode & 0o777).toBe(0o600);
    expect(statSync(hooksJsonPath).mode & 0o777).toBe(0o600);

    const manifest = JSON.parse(readFileSync(pluginJsonPath, "utf8")) as { keywords: string[] };
    expect(manifest.keywords).toContain(AGY_PLUGIN_MANAGED_KEYWORD);
    expect(isManagedAgyPluginManifest(readFileSync(pluginJsonPath, "utf8"))).toBe(true);

    const hooks = JSON.parse(readFileSync(hooksJsonPath, "utf8")) as {
      dealerboard: { hooks: Record<string, unknown[]> };
    };
    expect(Object.keys(hooks.dealerboard.hooks).sort()).toEqual([
      "PostToolUse",
      "PreInvocation",
      "PreToolUse",
      "SessionStart",
      "Stop",
    ]);
    expect(readFileSync(hooksJsonPath, "utf8")).toContain(`"\\"${EXEC_WITH_SPACES}\\" event agy"`);

    const agyBin = Bun.which("agy");
    if (agyBin !== null) {
      const validation = spawnSync(agyBin, ["plugin", "validate", pluginDir], { encoding: "utf8" });
      expect(validation.status).toBe(0);
    }

    const second = installAgyPlugin({
      geminiRoot,
      pluginTemplate: PLUGIN_TEMPLATE(),
      hooksTemplate: HOOKS_TEMPLATE(),
      executable: EXEC_WITH_SPACES,
    });
    expect(second).toBe("unchanged");
  });

  test("refuses to overwrite unmanaged plugin.json or orphan hooks.json", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    const pluginDir = join(geminiRoot, "config", "plugins", "dealerboard");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "hooks.json"), '{"user":true}\n');

    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-user-content");
    expect(readFileSync(join(pluginDir, "hooks.json"), "utf8")).toBe('{"user":true}\n');

    writeFileSync(join(pluginDir, "plugin.json"), '{"name":"dealerboard","version":"1.0.0","keywords":["custom"]}\n');
    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-user-content");
  });
});
```

- [ ] **Step 2: Run `test/agy-plugin-install.test.ts` to verify it fails**

Run: `bun test test/agy-plugin-install.test.ts`
Expected: FAIL (`Cannot find module '../scripts/agy-plugin-install'`).

- [ ] **Step 3: Create `extensions/agy/plugin.json`, `extensions/agy/hooks.json`, `scripts/agy-plugin-install.ts`, and wire `scripts/install-local.ts`**

Create `extensions/agy/plugin.json`:

```json
{
  "name": "dealerboard",
  "version": "1.0.0",
  "description": "Managed Dealerboard lifecycle hooks for Antigravity",
  "keywords": ["dealerboard", "x-dealerboard-managed-v1"]
}
```

Create `extensions/agy/hooks.json`:

```json
{
  "dealerboard": {
    "hooks": {
      "SessionStart": [
        {
          "type": "command",
          "command": "\"__DEALERBOARD_EXECUTABLE__\" event agy",
          "timeout": 5
        }
      ],
      "PreInvocation": [
        {
          "type": "command",
          "command": "\"__DEALERBOARD_EXECUTABLE__\" event agy",
          "timeout": 5
        }
      ],
      "PreToolUse": [
        {
          "matcher": "*",
          "hooks": [
            {
              "type": "command",
              "command": "\"__DEALERBOARD_EXECUTABLE__\" event agy",
              "timeout": 5
            }
          ]
        }
      ],
      "PostToolUse": [
        {
          "matcher": "*",
          "hooks": [
            {
              "type": "command",
              "command": "\"__DEALERBOARD_EXECUTABLE__\" event agy",
              "timeout": 5
            }
          ]
        }
      ],
      "Stop": [
        {
          "type": "command",
          "command": "\"__DEALERBOARD_EXECUTABLE__\" event agy",
          "timeout": 5
        }
      ]
    }
  }
}
```

Create `scripts/agy-plugin-install.ts`:

```ts
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AGY_PLUGIN_DIR_NAME = "dealerboard";
export const AGY_PLUGIN_MANIFEST_NAME = "plugin.json";
export const AGY_PLUGIN_HOOKS_NAME = "hooks.json";
export const AGY_PLUGIN_MANAGED_KEYWORD = "x-dealerboard-managed-v1";
export const AGY_PLUGIN_FILE_MODE = 0o600;

const EXECUTABLE_TOKEN = "__DEALERBOARD_EXECUTABLE__";

export type AgyPluginInstallOutcome =
  | "installed"
  | "skipped-no-gemini-home"
  | "skipped-user-content"
  | "unchanged";

export const isManagedAgyPluginManifest = (contents: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const keywords = (parsed as Record<string, unknown>)["keywords"];
    return Array.isArray(keywords) && keywords.includes(AGY_PLUGIN_MANAGED_KEYWORD);
  } catch {
    return false;
  }
};

export const installAgyPlugin = (options: {
  geminiRoot: string;
  pluginTemplate: string;
  hooksTemplate: string;
  executable: string;
}): AgyPluginInstallOutcome => {
  if (!existsSync(options.geminiRoot)) {
    return "skipped-no-gemini-home";
  }
  if (
    !isManagedAgyPluginManifest(options.pluginTemplate) ||
    !options.hooksTemplate.includes(EXECUTABLE_TOKEN)
  ) {
    throw new Error("agy plugin templates are missing the managed keyword or executable token");
  }

  const pluginDir = join(options.geminiRoot, "config", "plugins", AGY_PLUGIN_DIR_NAME);
  const manifestPath = join(pluginDir, AGY_PLUGIN_MANIFEST_NAME);
  const hooksPath = join(pluginDir, AGY_PLUGIN_HOOKS_NAME);

  const manifestExists = existsSync(manifestPath);
  const hooksExists = existsSync(hooksPath);
  if (manifestExists) {
    if (!isManagedAgyPluginManifest(readFileSync(manifestPath, "utf8"))) {
      return "skipped-user-content";
    }
  } else if (hooksExists) {
    return "skipped-user-content";
  }

  const escapedExecutable = JSON.stringify(options.executable).slice(1, -1);
  const renderedManifest = options.pluginTemplate;
  const renderedHooks = options.hooksTemplate.split(EXECUTABLE_TOKEN).join(escapedExecutable);

  if (
    manifestExists &&
    hooksExists &&
    readFileSync(manifestPath, "utf8") === renderedManifest &&
    readFileSync(hooksPath, "utf8") === renderedHooks
  ) {
    return "unchanged";
  }

  mkdirSync(pluginDir, { recursive: true });
  const tempHooks = join(pluginDir, `.${AGY_PLUGIN_HOOKS_NAME}.tmp-${process.pid}`);
  writeFileSync(tempHooks, renderedHooks, { mode: AGY_PLUGIN_FILE_MODE });
  renameSync(tempHooks, hooksPath);

  const tempManifest = join(pluginDir, `.${AGY_PLUGIN_MANIFEST_NAME}.tmp-${process.pid}`);
  writeFileSync(tempManifest, renderedManifest, { mode: AGY_PLUGIN_FILE_MODE });
  renameSync(tempManifest, manifestPath);
  return "installed";
};
```

In `scripts/install-local.ts`, add `installAgyPlugin` alongside `installGrokHook` (invoked right after `installGrokHook(paths);`) and update the summary paragraph to mention the managed Antigravity plugin alongside `pi`/`omp` shims and the `grok` hook file.

- [ ] **Step 4: Run `test/agy-plugin-install.test.ts` and typecheck to verify they pass**

Run: `bun test test/agy-plugin-install.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add extensions/agy/plugin.json extensions/agy/hooks.json scripts/agy-plugin-install.ts scripts/install-local.ts test/agy-plugin-install.test.ts
git commit -m "feat(install): add managed Antigravity plugin templates and installer"
```

---

### Task 4: Antigravity Hook Decoding, Subagent Registry Lifecycle, & 1-Hour Stale Lease

**Files:**
- Modify: `src/core/providers.ts:150-260`
- Modify: `src/core/registry.ts:375-455`, `src/core/registry.ts:534-577`, `src/core/registry.ts:1415-1425`
- Test: `test/providers.test.ts`, `test/registry.test.ts`

- [ ] **Step 1: Write failing unit tests in `test/providers.test.ts` and `test/registry.test.ts`**

In `test/providers.test.ts`, widen the helper `provider` parameter type to `Provider` and add a `describe("decodeNativeHook — agy", ...)` suite covering:
1. Primary `SessionStart` (`conversationId`, `cwd` or `workspacePaths[0]` fallback, `transcriptPath`, `modelName: "auto"` → `null` vs concrete `"gemini-3.1-pro"`).
2. Primary `PreInvocation` → `[SessionObserved, Activity]`.
3. Primary `PreToolUse` with `toolCall: { name: "ask_question", args: { secret: "ignored" } }` → `[Attention]`; other tools → `[Activity]`; `PostToolUse` → `[Activity]`.
4. Primary `Stop`: `terminationReason: "ERROR"` → `[BackgroundWorkCleared, StopFailure]`; `fullyIdle: false` → `[Activity, BackgroundWorkStarted]`; `fullyIdle: true` (or omitted) → `[BackgroundWorkCleared, Stop]`.
5. Native subagent (`parentConversationId: "root-1"`):
   - `agentName: "self"` normalizes `title` to `null`; `agentName: "researcher"` preserves `"researcher"`.
   - `rootConversationId: "coord-1"` (distinct from `parentConversationId: "worker-1"`) populates `fallbackParentSessionId: "coord-1"`.
   - `SessionStart` → `[SubagentStart]`, `PreInvocation` → `[SubagentObserved, Activity]`, `Stop` (`fullyIdle: false`) → `[Activity]`, `Stop` (`fullyIdle: true`) → `[SubagentStop]`.

In `test/registry.test.ts`, add tests covering:
1. `SubagentObserved` late-joining a missing child row (including falling back to `fallbackParentSessionId` when `parentSessionId` is absent from `active_sessions`), and backfilling `title`/`model`/`transcriptPath` on an existing `working` child row without resetting `status` or `status_since` or bumping `PRAGMA data_version` on a repeat identical `SubagentObserved`.
2. Nested `swarm` helper protection in `applySubagentStop`: coordinator `R` → worker `W` → helper `H`. When `W` emits `SubagentStop` while `H` is still active, `W` is retained (`ended_at` set, `status = 'idle'`) and `H` is **not** cascade-deleted; when `H` later emits `SubagentStop`, both `H` and the already-stopped `W` are deleted cleanly! And if `W` receives `[SubagentObserved, Activity]` before `H` stops, `W` clears `ended_at` and returns to `working`.
3. `pruneStaleSessions` ages out idle/abandoned `agy` rows using `zcodeCutoffIso` (1h) while keeping unviewed `agy` results (`unread_since` set) and live view clocks.

- [ ] **Step 2: Run `test/providers.test.ts` and `test/registry.test.ts` to verify they fail**

Run: `bun test test/providers.test.ts test/registry.test.ts`
Expected: FAIL (`agy` hook payloads decode to `[]`, `SubagentObserved` returns `"ignored"`).

- [ ] **Step 3: Implement `decodeAgyHook` in `src/core/providers.ts` and subagent/lease updates in `src/core/registry.ts`**

In `src/core/providers.ts`, add `decodeAgyHook(value: Record<string, unknown>, now: string): RegistryEvent[]` called when `provider === "agy"` at the top of `decodeNativeHook`:

```ts
const agyWorkspaceProject = (record: Record<string, unknown>): string | null => {
  const cwd = firstAllowlistedString(record, SAFE_FIELDS.cwd);
  if (cwd !== undefined) {
    return projectFromCwd(cwd);
  }
  const workspaces = record["workspacePaths"];
  if (Array.isArray(workspaces)) {
    for (const entry of workspaces) {
      if (typeof entry === "string" && entry.length > 0) {
        return projectFromCwd(boundString(entry));
      }
    }
  }
  return null;
};

const agyModelFrom = (record: Record<string, unknown>): string | null => {
  const raw = firstAllowlistedString(record, ["modelName", "model_name", "model"]);
  return raw === undefined || raw === "auto" ? null : raw;
};

const agyToolNameFrom = (record: Record<string, unknown>): string | undefined => {
  const toolCall = record["toolCall"];
  if (isRecord(toolCall)) {
    return firstAllowlistedString(toolCall, ["name"]);
  }
  return firstAllowlistedString(record, SAFE_FIELDS.toolName);
};

const decodeAgyHook = (record: Record<string, unknown>, now: string): RegistryEvent[] => {
  const hookName = firstAllowlistedString(record, SAFE_FIELDS.hookEventName);
  const sessionId = firstAllowlistedString(record, ["conversationId", "conversation_id", ...SAFE_FIELDS.sessionId]);
  if (hookName === undefined || sessionId === undefined) {
    return [];
  }
  const parentSessionId = firstAllowlistedString(record, ["parentConversationId", "parent_conversation_id"]);
  const rootSessionId = firstAllowlistedString(record, ["rootConversationId", "root_conversation_id"]);
  const project = agyWorkspaceProject(record);
  const transcriptPath = readTranscriptPath(record);
  const model = agyModelFrom(record);

  if (parentSessionId !== undefined && parentSessionId !== sessionId) {
    const rawAgentName = firstAllowlistedString(record, ["agentName", "agent_name"]);
    const title = rawAgentName === undefined || rawAgentName === "self" ? null : rawAgentName;
    const fallbackParentSessionId =
      rootSessionId !== undefined && rootSessionId !== parentSessionId && rootSessionId !== sessionId
        ? rootSessionId
        : null;
    switch (hookName) {
      case "SessionStart":
        return [
          {
            kind: "SubagentStart",
            provider: "agy",
            sessionId,
            parentSessionId,
            fallbackParentSessionId,
            title,
            project,
            transcriptPath,
            model,
            observedAt: now,
          },
        ];
      case "PreInvocation":
        return [
          {
            kind: "SubagentObserved",
            provider: "agy",
            sessionId,
            parentSessionId,
            fallbackParentSessionId,
            title,
            project,
            transcriptPath,
            model,
            observedAt: now,
          },
          statusEvent("Activity", "agy", sessionId, now),
        ];
      case "PreToolUse":
        return agyToolNameFrom(record) === "ask_question"
          ? [statusEvent("Attention", "agy", sessionId, now)]
          : [statusEvent("Activity", "agy", sessionId, now)];
      case "PostToolUse":
        return [statusEvent("Activity", "agy", sessionId, now)];
      case "Stop":
        return firstAllowlistedBoolean(record, ["fullyIdle", "fully_idle"]) === false
          ? [statusEvent("Activity", "agy", sessionId, now)]
          : [statusEvent("SubagentStop", "agy", sessionId, now)];
      default:
        return [];
    }
  }

  switch (hookName) {
    case "SessionStart":
      return [
        {
          kind: "SessionStart",
          provider: "agy",
          sessionId,
          title: null,
          project,
          ghosttyTerminalId: null,
          transcriptPath,
          model,
          observedAt: now,
        },
      ];
    case "PreInvocation":
      return [
        {
          kind: "SessionObserved",
          provider: "agy",
          sessionId,
          title: null,
          project,
          transcriptPath,
          model,
          observedAt: now,
        },
        statusEvent("Activity", "agy", sessionId, now),
      ];
    case "PreToolUse":
      return agyToolNameFrom(record) === "ask_question"
        ? [statusEvent("Attention", "agy", sessionId, now)]
        : [statusEvent("Activity", "agy", sessionId, now)];
    case "PostToolUse":
      return [statusEvent("Activity", "agy", sessionId, now)];
    case "Stop": {
      const reason = firstAllowlistedString(record, ["terminationReason", "termination_reason"]);
      if (reason === "ERROR") {
        return [statusEvent("BackgroundWorkCleared", "agy", sessionId, now), statusEvent("StopFailure", "agy", sessionId, now)];
      }
      if (firstAllowlistedBoolean(record, ["fullyIdle", "fully_idle"]) === false) {
        return [statusEvent("Activity", "agy", sessionId, now), statusEvent("BackgroundWorkStarted", "agy", sessionId, now)];
      }
      return [statusEvent("BackgroundWorkCleared", "agy", sessionId, now), statusEvent("Stop", "agy", sessionId, now)];
    }
    default:
      return [];
  }
};
```

*(Note: verify `readTranscriptPath` in `src/core/providers.ts` returns `null` when `transcriptPath` exceeds 256 code points rather than truncating into a nonexistent path — match the existing helper in `src/core/providers.ts` lines 135-155.)*

In `src/core/registry.ts`:
1. Add `resolveProspectiveParent(db, provider, sessionId, parentSessionId, fallbackParentSessionId)`:
   ```ts
   const resolveProspectiveParent = (
     db: Database,
     provider: Provider,
     sessionId: string,
     parentSessionId: string,
     fallbackParentSessionId?: string | null,
   ): string | null => {
     if (isValidProspectiveParent(db, provider, sessionId, parentSessionId)) {
       return parentSessionId;
     }
     if (
       typeof fallbackParentSessionId === "string" &&
       fallbackParentSessionId.length > 0 &&
       isValidProspectiveParent(db, provider, sessionId, fallbackParentSessionId)
     ) {
       return fallbackParentSessionId;
     }
     return null;
   };
   ```
2. Update `applySubagentStart` to use `resolveProspectiveParent`, store `transcript_path = COALESCE(?, transcript_path)` on `UPDATE` (clearing `ended_at = NULL`), and pass `event.transcriptPath ?? null` in the `INSERT` values list.
3. Add `applySubagentObserved` and wire `case "SubagentObserved":` in `applyEvent`:
   ```ts
   const applySubagentObserved = (
     db: Database,
     event: Extract<RegistryEvent, { kind: "SubagentObserved" }>,
   ): MutationResult => {
     const existing = getRow(db, event.provider, event.sessionId);
     if (existing === null) {
       return applySubagentStart(db, { ...event, kind: "SubagentStart" });
     }
     if (existing.parent_session_id === null) {
       return "ignored";
     }
     const result = db.run(
       `UPDATE active_sessions
        SET title = COALESCE(title, ?),
            project = COALESCE(project, ?),
            model = COALESCE(model, ?),
            transcript_path = COALESCE(transcript_path, ?),
            ended_at = NULL
        WHERE provider = ? AND session_id = ?
          AND (
            ended_at IS NOT NULL
            OR (? IS NOT NULL AND title IS NULL)
            OR (? IS NOT NULL AND project IS NULL)
            OR (? IS NOT NULL AND model IS NULL)
            OR (? IS NOT NULL AND transcript_path IS NULL)
          )`,
       [
         event.title,
         event.project,
         event.model,
         event.transcriptPath,
         event.provider,
         event.sessionId,
         event.title,
         event.project,
         event.model,
         event.transcriptPath,
       ],
     );
     return result.changes > 0 ? "applied" : "ignored";
   };
   ```
4. Update `applySubagentStop` to retain stopped intermediate children while descendants remain active, and clean up `ended_at IS NOT NULL` child ancestors bottom-up once leaves stop:
   ```ts
   const hasDirectChildren = (db: Database, provider: Provider, sessionId: string): boolean =>
     db
       .query("SELECT 1 FROM active_sessions WHERE provider = ? AND parent_session_id = ? LIMIT 1")
       .get(provider, sessionId) !== null;

   const applySubagentStop = (db: Database, event: Extract<RegistryEvent, { kind: "SubagentStop" }>): MutationResult => {
     const existing = getRow(db, event.provider, event.sessionId);
     if (existing === null || existing.parent_session_id === null) {
       return "ignored";
     }
     if (hasDirectChildren(db, event.provider, event.sessionId)) {
       db.run(
         `UPDATE active_sessions
          SET status = 'idle',
              ended_at = ?,
              status_since = CASE WHEN status IS NOT 'idle' THEN ? ELSE status_since END,
              updated_at = ?
          WHERE provider = ? AND session_id = ?`,
         [event.observedAt, event.observedAt, event.observedAt, event.provider, event.sessionId],
       );
       return "applied";
     }
     let parentId: string | null = existing.parent_session_id;
     db.run("DELETE FROM active_sessions WHERE provider = ? AND session_id = ?", [event.provider, event.sessionId]);
     while (parentId !== null) {
       const ancestor = getRow(db, event.provider, parentId);
       if (
         ancestor === null ||
         ancestor.parent_session_id === null ||
         ancestor.ended_at === null ||
         hasDirectChildren(db, event.provider, parentId)
       ) {
         break;
       }
       const nextParentId = ancestor.parent_session_id;
       db.run("DELETE FROM active_sessions WHERE provider = ? AND session_id = ?", [event.provider, parentId]);
       parentId = nextParentId;
     }
     return "applied";
   };
   ```
5. In `pruneStaleSessions` (`src/core/registry.ts:1417`), include `"agy"` on the shorter no-`SessionEnd` cutoff:
   ```ts
   const inLease =
     row.provider === "zcode" || row.provider === "agy"
       ? row.updated_at >= zcodeCutoffIso
       : row.updated_at >= cutoffIso;
   ```

- [ ] **Step 4: Run `test/providers.test.ts`, `test/registry.test.ts`, and typecheck**

Run: `bun test test/providers.test.ts test/registry.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/providers.ts src/core/registry.ts test/providers.test.ts test/registry.test.ts
git commit -m "feat(providers,registry): decode agy hooks, nested subagents, and 1h stale lease"
```

---

### Task 5: Paseo `"antigravity"` Overlay Join & `runtimeInfo.model` Backfill

**Files:**
- Modify: `src/core/paseo.ts:57-91`, `src/core/paseo.ts:125-134`, `src/core/paseo.ts:190-245`
- Modify: `src/core/registry.ts:999-1018`, `src/core/registry.ts:1102-1115`
- Test: `test/paseo.test.ts`, `test/registry.test.ts`

- [ ] **Step 1: Write failing tests in `test/paseo.test.ts` and `test/registry.test.ts`**

In `test/paseo.test.ts`, add tests verifying:
1. `"provider": "antigravity"` maps to `"agy"` and unwraps `"runtimeInfo": { "sessionId": "plugin:{\"version\":1,\"data\":{\"conversationId\":\"67c5e425-bd1e-4e7d-bced-6e51c78b1693\"}}", "model": "gemini-3.1-pro-high" }` into `sessionId: "67c5e425-bd1e-4e7d-bced-6e51c78b1693"` and `model: "gemini-3.1-pro-high"`.
2. When `runtimeInfo.sessionId` is absent, falls back to `persistence.sessionId` (`"plugin:{...}"`) or `persistence.metadata.pluginProviderPersistence.data.conversationId`.
3. Malformed `"plugin:not-json"` or `"plugin:{\"version\":1,\"data\":{}}"` yields `null` (record skipped rather than emitting raw `"plugin:..."`).
4. `runtimeInfo.model` values `"auto"`, `"default"`, and `""` normalize to `model: null`.

In `test/registry.test.ts` (`syncPaseoStates`), add a test verifying:
- When a top-level `agy` row has `model = null` and `syncPaseoStates` receives `model: "gemini-3.1-pro-high"`, `model` is backfilled to `"gemini-3.1-pro-high"` (`changed === 1`, `0` on repeat pass).
- When a top-level row already has a non-null `model` (e.g. `"claude-opus-4-6[1m]"`), `syncPaseoStates` with `model: "opus"` leaves the stored `model` untouched (`0` oscillation).

- [ ] **Step 2: Run `test/paseo.test.ts` and `test/registry.test.ts` to verify they fail**

Run: `bun test test/paseo.test.ts test/registry.test.ts`
Expected: FAIL (`antigravity` skipped, `plugin:{...}` not unwrapped, `model` missing).

- [ ] **Step 3: Implement Paseo `"antigravity"` normalization & `model` backfill**

In `src/core/paseo.ts`:
1. Add `["antigravity", "agy"]` to `PROVIDER_ALIASES`.
2. Add `model: string | null` to `PaseoAgentState`.
3. Update `sessionIdFrom` and add `modelFromRuntime`:
   ```ts
   const unwrapSessionId = (raw: string): string | null => {
     if (!raw.startsWith("plugin:")) {
       return raw.length > 0 ? boundString(raw) : null;
     }
     try {
       const parsed: unknown = JSON.parse(raw.slice("plugin:".length));
       if (!isRecord(parsed) || !isRecord(parsed["data"])) {
         return null;
       }
       const conversationId = parsed["data"]["conversationId"];
       return typeof conversationId === "string" && conversationId.length > 0 ? boundString(conversationId) : null;
     } catch {
       return null;
     }
   };

   const sessionIdFrom = (value: Record<string, unknown>, container: string): string | null => {
     const nested = value[container];
     if (!isRecord(nested)) {
       return null;
     }
     const sessionId = nested["sessionId"];
     if (typeof sessionId === "string" && sessionId.length > 0) {
       return unwrapSessionId(sessionId);
     }
     if (container === "persistence" && isRecord(nested["metadata"])) {
       const pluginPersistence = nested["metadata"]["pluginProviderPersistence"];
       if (isRecord(pluginPersistence) && isRecord(pluginPersistence["data"])) {
         const conversationId = pluginPersistence["data"]["conversationId"];
         if (typeof conversationId === "string" && conversationId.length > 0) {
           return boundString(conversationId);
         }
       }
     }
     return null;
   };

   const modelFromRuntime = (value: Record<string, unknown>): string | null => {
     const runtime = value["runtimeInfo"];
     if (!isRecord(runtime)) {
       return null;
     }
     const model = runtime["model"];
     if (typeof model !== "string" || model.length === 0 || model === "auto" || model === "default") {
       return null;
     }
     return boundString(model);
   };
   ```
4. Include `model: modelFromRuntime(parsed)` in the returned `PaseoAgentState`.

In `src/core/registry.ts`:
1. Add `model?: string | null;` to `PaseoSyncState`.
2. In `syncPaseoStates`, right after the `if (state.title !== null)` block:
   ```ts
   if (state.model !== undefined && state.model !== null) {
     const modelResult = db.run(
       "UPDATE active_sessions SET model = ? WHERE provider = ? AND session_id = ? AND parent_session_id IS NULL AND model IS NULL",
       [state.model, state.provider, state.sessionId],
     );
     changed += modelResult.changes;
   }
   ```

- [ ] **Step 4: Run `test/paseo.test.ts`, `test/registry.test.ts`, and typecheck**

Run: `bun test test/paseo.test.ts test/registry.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/paseo.ts src/core/registry.ts test/paseo.test.ts test/registry.test.ts
git commit -m "feat(paseo): join antigravity plugin sessions and backfill concrete runtime models"
```

---

### Task 6: Session Facts Resolver (`conversation_summaries.db` WAL Titles & `transcript.jsonl` Activity)

**Files:**
- Modify: `src/core/registry.ts:632-660`, `src/core/registry.ts:963-974`
- Modify: `src/core/titles.ts:55-90`, `src/core/titles.ts:495-535`, `src/core/titles.ts:705-768`
- Modify: `src/core/cli.ts:544-551`
- Test: `test/titles.test.ts`, `test/registry.test.ts`

- [ ] **Step 1: Write failing tests in `test/titles.test.ts` and `test/registry.test.ts`**

In `test/registry.test.ts`, add a test verifying `listTitleTargets` includes active `agy` child rows (`parent_session_id IS NOT NULL`) with `isSubagent: true` alongside top-level rows (`isSubagent: false`).

In `test/titles.test.ts`, add a `describe("agy session facts", ...)` suite verifying:
1. WAL-mode `conversation_summaries.db`: create a temp SQLite database with `PRAGMA journal_mode = WAL`, table `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '')`, insert `(conv-1, "")`, run `resolver.resolve(...)` (`titles` empty), then update `title = "Add AGY support"` on the open WAL writer connection **without** checkpointing the main `.db` file, and run `resolver.resolve(...)` again — asserting `"Add AGY support"` resolves immediately!
2. `agy` subagent row (`isSubagent: true`) with an existing `title: "researcher"` skips DB title overwrite, whereas an `agy` subagent row with `title: null` (e.g. normalized `"self"`) resolves a non-empty summary title if present.
3. `transcript.jsonl` `PLANNER_RESPONSE` activity classification:
   - `tool_calls: [{ name: "read_file", args: { Path: "\"/secret/file.ts\"" } }]` → `"File"` (never leaks `/secret/file.ts`).
   - `tool_calls: [{ name: "run_command", args: { CommandLine: "\"rm -rf /\"", WaitMsBeforeAsync: "5000" } }]` → `"Command"`.
   - `tool_calls: [{ name: "search_web", args: { query: "\"antigravity\"", domain: "null" } }]` → `"Search"`.
   - `tool_calls: [{ name: "fetch", args: { Url: "\"https://example.com\"" } }]` → `"Request"`.
   - `tool_calls: [{ name: "invoke_subagent", args: { TypeName: "\"self\"" } }]` → `"Tool"`.

- [ ] **Step 2: Run `test/titles.test.ts` and `test/registry.test.ts` to verify they fail**

Run: `bun test test/titles.test.ts test/registry.test.ts`
Expected: FAIL (`agy` targets resolve neither titles nor activities).

- [ ] **Step 3: Implement `listTitleTargets` widening, `readAgyTitles`, `agyActivityFromTail`, and `cli.ts` wiring**

In `src/core/registry.ts`, add `isSubagent?: boolean;` to `TitleTarget` and update `listTitleTargets`:

```ts
export const listTitleTargets = (db: Database): TitleTarget[] =>
  db
    .query(
      `SELECT provider, session_id, parent_session_id, title, model, activity_line, transcript_path FROM active_sessions
       WHERE parent_session_id IS NULL OR provider IN ('codex', 'agy')
       ORDER BY logical_slot ASC`,
    )
    .all()
    .map((row) => {
      const { provider, session_id, parent_session_id, title, model, activity_line, transcript_path } = row as {
        provider: Provider;
        session_id: string;
        parent_session_id: string | null;
        title: string | null;
        model: string | null;
        activity_line: string | null;
        transcript_path: string | null;
      };
      return {
        provider,
        sessionId: session_id,
        isSubagent: parent_session_id !== null,
        title,
        model,
        activityLine: activity_line,
        transcriptPath: transcript_path,
      };
    });
```

In `src/core/titles.ts`:
1. Add optional `agyDatabasePath?: string` to `SessionFactsResolverDependencies`.
2. Add `readAgyTitles(databasePath: string | undefined, sessionIds: readonly string[]): Map<string, string>` (opening `new Database(databasePath, { readonly: true, create: false })` per pass with no main-file stat cache because of WAL mode, running `SELECT conversation_id, title FROM conversation_summaries WHERE conversation_id IN (...)`, normalizing whitespace/bounding to `MAX_TITLE_CODE_POINTS`, ignoring empty titles, closing in `finally`, and returning `new Map()` on any error).
3. Add `agyActivityFromTail(tail: string): string | null` and stat-cached `agyTranscriptActivity(path: string)`:
   ```ts
   const AGY_FILE_KEYS = ["Path", "TargetFile", "AbsolutePath", "file_path", "path"] as const;
   const AGY_COMMAND_KEYS = ["CommandLine", "command", "cmd"] as const;
   const AGY_SEARCH_KEYS = ["Query", "SearchPath", "Pattern", "query", "pattern"] as const;
   const AGY_URL_KEYS = ["Url", "url"] as const;

   const hasNonEmptyAgyArg = (args: Record<string, unknown>, keys: readonly string[]): boolean => {
     for (const key of keys) {
       const value = args[key];
       if (typeof value === "string" && value.length > 0 && value !== "null" && value !== '""') {
         return true;
       }
     }
     return false;
   };

   export const agyActivityFromTail = (tail: string): string | null => {
     const lines = completeLines(tail);
     for (let index = lines.length - 1; index >= 0; index -= 1) {
       const line = lines[index];
       if (line === undefined || line.length === 0) continue;
       let parsed: unknown;
       try {
         parsed = JSON.parse(line);
       } catch {
         continue;
       }
       if (!isRecord(parsed) || parsed["type"] !== "PLANNER_RESPONSE" || !Array.isArray(parsed["tool_calls"])) {
         continue;
       }
       const calls = parsed["tool_calls"];
       for (let callIndex = calls.length - 1; callIndex >= 0; callIndex -= 1) {
         const call = calls[callIndex];
         if (!isRecord(call) || typeof call["name"] !== "string" || call["name"].length === 0) {
           continue;
         }
         const args = isRecord(call["args"]) ? call["args"] : null;
         if (args !== null) {
           if (hasNonEmptyAgyArg(args, AGY_FILE_KEYS)) return "File";
           if (hasNonEmptyAgyArg(args, AGY_COMMAND_KEYS)) return "Command";
           if (hasNonEmptyAgyArg(args, AGY_SEARCH_KEYS)) return "Search";
           if (hasNonEmptyAgyArg(args, AGY_URL_KEYS)) return "Request";
         }
         return "Tool";
       }
     }
     return null;
   };
   ```
4. In `resolve(targets)` inside `createSessionFactsResolver`:
   ```ts
   } else if (target.provider === "agy") {
     if (!(target.isSubagent === true && target.title !== null)) {
       agyById ??= readAgyTitles(
         dependencies.agyDatabasePath,
         targets
           .filter((candidate) => candidate.provider === "agy" && !(candidate.isSubagent === true && candidate.title !== null))
           .map((candidate) => candidate.sessionId),
       );
       resolvedTitle = agyById.get(target.sessionId) ?? null;
     }
     if (target.transcriptPath !== null) {
       resolvedActivity = await agyTranscriptActivity(target.transcriptPath);
     }
   }
   ```
5. In `src/core/cli.ts` (`runDaemon`, line 544), pass `agyDatabasePath: join(daemonPaths.home, ".gemini/antigravity-cli/conversation_summaries.db")` to `createSessionFactsResolver`.

- [ ] **Step 4: Run `test/titles.test.ts`, `test/registry.test.ts`, and typecheck**

Run: `bun test test/titles.test.ts test/registry.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/registry.ts src/core/titles.ts src/core/cli.ts test/titles.test.ts test/registry.test.ts
git commit -m "feat(titles): resolve WAL agy conversation titles and transcript activity"
```

---

### Task 7: Antigravity Quota Collection, Dual-Pool Window Mapping, & `launchd` `PATH`

**Files:**
- Modify: `src/quota-snapshot.ts:36-40`
- Modify: `src/core/codexbar-usage.ts:71-137`
- Modify: `src/core/quota.ts:165-205`
- Modify: `app/src/provider-marks.ts:174-182`
- Modify: `app/src/rail.ts:44-58`
- Modify: `app/src/quota-details.ts:19-26`
- Modify: `app/styles.css:932-936`, `app/styles.css:1054-1057`
- Create: `test/fixtures/quota/codexbar-antigravity.json`
- Test: `test/quota-codexbar.test.ts`, `test/quota-snapshot.test.ts`, `test/quota.test.ts`, `test/strip-quota.test.ts`, `test/strip-provider-marks.test.ts`

- [ ] **Step 1: Create fixture and write failing quota tests**

Create `test/fixtures/quota/codexbar-antigravity.json`:

```json
[
  {
    "provider": "antigravity",
    "source": "cli",
    "usage": {
      "updatedAt": "2030-01-01T00:00:00Z",
      "identity": { "providerID": "antigravity", "loginMethod": "Google AI Pro" },
      "primary": {
        "windowMinutes": 300,
        "usedPercent": 20,
        "resetsAt": "2030-01-01T05:00:00Z",
        "resetDescription": "Gemini 5h"
      },
      "secondary": {
        "windowMinutes": 300,
        "usedPercent": 60,
        "resetsAt": "2030-01-01T04:00:00Z",
        "resetDescription": "Claude/GPT 5h"
      },
      "tertiary": null,
      "extraRateWindows": [
        {
          "id": "gemini-5h",
          "title": "Gemini 5-hour",
          "window": { "windowMinutes": 300, "usedPercent": 20, "resetsAt": "2030-01-01T05:00:00Z" }
        },
        {
          "id": "gemini-weekly",
          "title": "Gemini weekly",
          "window": { "windowMinutes": 10080, "usedPercent": 10, "resetsAt": "2030-01-08T00:00:00Z" }
        },
        {
          "id": "claude-gpt-5h",
          "title": "Claude/GPT 5-hour",
          "window": { "windowMinutes": 300, "usedPercent": 60, "resetsAt": "2030-01-01T04:00:00Z" }
        },
        {
          "id": "claude-gpt-weekly",
          "title": "Claude/GPT weekly",
          "window": { "windowMinutes": 10080, "usedPercent": 35, "resetsAt": "2030-01-08T00:00:00Z" }
        }
      ]
    }
  }
]
```

In `test/quota-codexbar.test.ts`, add tests verifying:
1. `parseCodexbarUsage(antigravityCliJson, "antigravity")` returns `session: null`, `weekly: null`, and the 4 `extras` labeled `"Gemini 5h"`, `"Gemini wk"`, `"Claude/GPT 5h"`, and `"Claude/GPT wk"` (`percentRemaining`: `80`, `90`, `40`, `65`).
2. Nameless `extraRateWindows` (`{ window: ... }` with no `id`/`title`) are filtered out *before* branching so `"antigravity"` does not return an empty 0-window reading when `primary`/`secondary` exist.
3. Widget-snapshot fallback (`extraRateWindows` absent, `primary` at `usedPercent: 0` / `300m` and `secondary` at `usedPercent: 100` / `300m`) preserves **both** 5h pools (`extras`: `"Pool 1 5h"` at `100%` and `"Pool 2 5h"` at `0%`) so the `0%` second pool binds the rail meter instead of being dropped.

In `test/quota.test.ts`:
- Add `antigravity: "codexbar-antigravity.json"` to `FIXTURE_BY_PROVIDER`, append `"agy"` to `ALL_PROVIDERS` and `PROBING_PROVIDERS`, update the probe-count assertions (`4` → `5`, `8` → `10`, `callsAfterFirstPass + 5`, `["claude", "codex", "zai", "qwen", "agy"]`), and add a unit test for `buildQuotaExecPath("/Users/test", "/usr/bin:/bin")` prepending `/Users/test/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin` without duplicating existing entries.

In `test/strip-quota.test.ts` (line 327) and `test/strip-provider-marks.test.ts` (line 72):
- Update expected provider order to `["claude", "codex", "kimi", "zai", "qwen", "agy"]` and assert `QUOTA_PROVIDER_ICONS.agy === PROVIDER_ICONS.agy`.

- [ ] **Step 2: Run the quota tests to verify they fail**

Run: `bun test test/quota-codexbar.test.ts test/quota-snapshot.test.ts test/quota.test.ts test/strip-quota.test.ts test/strip-provider-marks.test.ts`
Expected: FAIL (`"agy"` not in `QUOTA_PROVIDER_KEYS`, `antigravity` windows not normalized).

- [ ] **Step 3: Implement Antigravity quota contract, window normalization, `PATH` helper, and rail metadata**

1. In `src/quota-snapshot.ts`:
   ```ts
   export const QUOTA_PROVIDER_KEYS = ["claude", "codex", "kimi", "zai", "qwen", "agy"] as const;
   ```
2. In `src/core/codexbar-usage.ts`:
   - Add `antigravity: "AGY"` to `CODEXBAR_DISPLAY_NAMES` and normalize Antigravity extra labels:
     ```ts
     const antigravityExtraLabel = (title: string): string =>
       capQuotaExtraWindowLabel(
         title
           .replace(/\b5-hour\b/giu, "5h")
           .replace(/\bweekly\b/giu, "wk")
           .trim(),
       );
     ```
   - In `parseCodexbarRecord(entry, provider)`:
     ```ts
     if (provider === "antigravity") {
       const namedExtras: QuotaExtraWindow[] = [];
       for (const extra of rawExtras) {
         const name = extra.id ?? extra.title;
         if (name === null) continue;
         namedExtras.push({
           id: name,
           label: antigravityExtraLabel(extra.title ?? name),
           ...toWindowReading(extra.window),
         });
         if (namedExtras.length >= QUOTA_EXTRA_WINDOWS_LIMIT) break;
       }
       if (namedExtras.length > 0) {
         return { session: null, weekly: null, extras: namedExtras };
       }
       const subDayWindows = windows.filter((window) => window.windowMinutes < DAY_WINDOW_MINUTES);
       if (subDayWindows.length >= 2) {
         const fallbackExtras: QuotaExtraWindow[] = [];
         let poolIndex = 1;
         for (const window of windows) {
           if (fallbackExtras.length >= QUOTA_EXTRA_WINDOWS_LIMIT) break;
           const isWeekly = window.windowMinutes >= DAY_WINDOW_MINUTES;
           const id = isWeekly ? `pool-wk-${String(poolIndex)}` : `pool-5h-${String(poolIndex)}`;
           const label = isWeekly ? `Pool ${String(poolIndex)} wk` : `Pool ${String(poolIndex)} 5h`;
           poolIndex += 1;
           fallbackExtras.push({ id, label: capQuotaExtraWindowLabel(label), ...toWindowReading(window) });
         }
         return { session: null, weekly: null, extras: fallbackExtras };
       }
     }
     ```
3. In `src/core/quota.ts`:
   - Add `agy: "antigravity"` to `CODEXBAR_PROVIDER_ARGS`.
   - Export `buildQuotaExecPath(home = homedir(), currentPath = process.env["PATH"])`:
     ```ts
     export const buildQuotaExecPath = (
       home: string = homedir(),
       currentPath: string | undefined = process.env["PATH"],
     ): string => {
       const base = currentPath && currentPath.length > 0 ? currentPath.split(":") : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
       const prepended = [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
       const seen = new Set<string>();
       const ordered: string[] = [];
       for (const entry of [...prepended, ...base]) {
         if (entry.length > 0 && !seen.has(entry)) {
           seen.add(entry);
           ordered.push(entry);
         }
       }
       return ordered.join(":");
     };
     ```
   - Pass `env: { ...process.env, PATH: buildQuotaExecPath() }` in `Bun.spawn([binaryPath, ...args], { stdout: "pipe", stderr: "ignore", env: { ...process.env, PATH: buildQuotaExecPath() } })` inside `spawnExec`.
4. In `app/src/provider-marks.ts`, add `agy: ANTIGRAVITY_ICON` to `QUOTA_PROVIDER_ICONS`.
5. In `app/src/rail.ts`, add `agy: "AGY"` to `PROVIDER_LABELS` and `agy: "A"` to `PROVIDER_CHIP_LETTERS`.
6. In `app/src/quota-details.ts`, add `agy: "AGY"` to `PROVIDER_LABELS`.
7. In `app/styles.css`, add:
   ```css
   .rail-quota[data-provider="agy"] {
     --quota-provider-color: #818cf8;
   }
   ```
   and
   ```css
   .quota-chip[data-provider="agy"] {
     color: #818cf8;
   }
   ```

- [ ] **Step 4: Run all quota and strip-mark tests plus typecheck**

Run: `bun test test/quota-codexbar.test.ts test/quota-snapshot.test.ts test/quota.test.ts test/strip-quota.test.ts test/strip-provider-marks.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/quota-snapshot.ts src/core/codexbar-usage.ts src/core/quota.ts app/src/provider-marks.ts app/src/rail.ts app/src/quota-details.ts app/styles.css test/fixtures/quota/codexbar-antigravity.json test/quota-codexbar.test.ts test/quota.test.ts test/strip-quota.test.ts test/strip-provider-marks.test.ts
git commit -m "feat(quota): add Antigravity dual-pool quota collection and rail metadata"
```

---

### Task 8: Scrollable `.rail-quota-zone`, `.quota-tag` Width, Docs, & Full Repository Gate

**Files:**
- Modify: `test/support/fake-dom.ts:7-12`
- Modify: `app/src/rail.ts:394-412`
- Modify: `app/styles.css:770-788`, `app/styles.css:805-810`, `app/styles.css:892-915`, `app/styles.css:1151-1155`
- Modify: `docs/hook-configuration.md`
- Modify: `README.md`
- Test: `test/strip-rail.test.ts`

- [ ] **Step 1: Write failing tests in `test/strip-rail.test.ts` for in-place `.rail-quota-zone` reuse and `scrollTop` preservation**

In `test/strip-rail.test.ts`, add tests verifying:
1. Rendering an `"agy"` 4-window panel displays `"AGY"` and its binding tag (e.g. `"Claude/GPT 5h"` at `40%`), and `quotaDetailsModel` lists all 4 windows (`Gemini 5h`, `Gemini wk`, `Claude/GPT 5h`, `Claude/GPT wk`).
2. Across consecutive `renderRail(root, model1)` and `renderRail(root, model2)` calls (e.g. minute countdown rollover or density change), the `.rail-quota-zone` element reference on `root.children` is **identical** (`zoneAfter === zoneBefore`) and its `scrollTop = 148` is preserved intact!
3. `app/styles.css` sets `overflow-y: auto` on `.rail-quota-zone`, `overflow: hidden` and `min-height: 0` on `#rail`, `flex-shrink: 0` on `.rail-tokens` and `.rail-unread`, and `max-width: calc(5.625vw * var(--quota-scale))` on `.quota-single-reading .quota-tag`.

- [ ] **Step 2: Run `test/strip-rail.test.ts` to verify the new tests fail**

Run: `bun test test/strip-rail.test.ts`
Expected: FAIL (`zoneAfter !== zoneBefore`, `scrollTop` reset to `0`, CSS rules absent).

- [ ] **Step 3: Implement `FakeElement.scrollTop`, in-place `renderRail` `.rail-quota-zone` reuse, CSS layout, and docs**

1. In `test/support/fake-dom.ts`, add `scrollTop = 0;` to `FakeElement`.
2. In `app/src/rail.ts` (`renderRail`):
   ```ts
   const existingQuotaZone = (root: HTMLElement): HTMLElement | null => {
     for (const child of Array.from(root.children)) {
       if (child.className === "rail-quota-zone") {
         return child as HTMLElement;
       }
     }
     return null;
   };

   export const renderRail = (root: HTMLElement, model: RailModel): void => {
     const tokens = tokensSection(model.tokens);
     const nowMs = model.now.getTime();
     const zone = existingQuotaZone(root) ?? document.createElement("div");
     zone.className = "rail-quota-zone";
     const density = QUOTA_DENSITY_PRESETS[model.quotaDensity];
     zone.dataset["density"] = model.quotaDensity;
     zone.style.setProperty("--quota-scale", String(density.scale));
     zone.style.setProperty("--quota-row-height", `${(density.rowHeight / 7.2).toString()}vh`);
     zone.style.setProperty("--quota-provider-gap", `${(density.providerGap / 7.2).toString()}vh`);
     zone.replaceChildren(...model.quota.map((quota) => quotaSection(quota, nowMs)));

     const sections: HTMLElement[] = [];
     if (tokens !== null) {
       sections.push(tokens);
     }
     sections.push(unreadSection(model), zone);
     root.replaceChildren(...sections);
   };
   ```
3. In `app/styles.css`:
   - `#rail`: set `justify-content: flex-start; min-height: 0; overflow: hidden;` (replacing `justify-content: space-between;`).
   - `.rail-tokens` and `.rail-unread`: add `flex-shrink: 0;`.
   - `.rail-quota-zone`: add `overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; scrollbar-width: none;` and `.rail-quota-zone::-webkit-scrollbar { display: none; }`.
   - `.quota-single-reading .quota-tag`: update `max-width: calc(5.625vw * var(--quota-scale)); /* 144px */`.
4. Update `docs/hook-configuration.md` (document the managed `~/.gemini/config/plugins/dealerboard/` Antigravity plugin alongside Pi/OMP/Grok, its `"{}\n"` observe-only stdout contract, native `invoke_subagent` / `swarm` child projection, Paseo `"antigravity"` overlay, and 1-hour stale lease) and `README.md` (add Antigravity / `agy` to supported providers and quota providers).

- [ ] **Step 4: Run `test/strip-rail.test.ts` and the full repository check gate**

Run: `bun test test/strip-rail.test.ts && bun run check`
Expected: PASS (`biome`, `typecheck`, full `bun test` suite, and build checks all exit `0`).

- [ ] **Step 5: Commit**

```bash
git add test/support/fake-dom.ts app/src/rail.ts app/styles.css test/strip-rail.test.ts docs/hook-configuration.md README.md
git commit -m "feat(rail,docs): make quota rail scrollable in place and document agy integration"
```
