import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeGhosttyBindingContext } from "../src/core/claude-ghostty-binding";
import { type CliDependencies, MAX_STDIN_BYTES, runCli } from "../src/core/cli";
import { createFileDiagnostics, type DiagnosticRecord } from "../src/core/diagnostics";
import type { EvenerCollector } from "../src/core/evener";
import { type AppPaths, resolveAppPaths } from "../src/core/paths";
import { readProjection } from "../src/core/projection";
import type { QuotaCollector } from "../src/core/quota";
import { applyRegistryEvents, listSessions, sweepExpiredResults, viewSession } from "../src/core/registry";
import { initializeDatabase, openRegistryDatabase } from "../src/core/schema";
import type { TokenUsageCollector } from "../src/core/token-usage";
import type { RegistryEvent } from "../src/protocol";

const NOW = "2026-08-06T00:00:00.000Z";
const LATER = "2026-08-06T00:01:00.000Z";
const DIAGNOSTIC_KEYS = new Set(["timestamp", "component", "code", "provider", "sessionId"]);

let tempHome: string;
let paths: AppPaths;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "dealerboard-cli-"));
  paths = resolveAppPaths(tempHome);
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

const stdinOf = (text: string, chunkSize = Number.POSITIVE_INFINITY): AsyncIterable<Uint8Array> => {
  const bytes = new TextEncoder().encode(text);
  return (async function* () {
    if (chunkSize === Number.POSITIVE_INFINITY) {
      if (bytes.byteLength > 0) {
        yield bytes;
      }
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      yield bytes.subarray(offset, offset + chunkSize);
    }
  })();
};

type Harness = {
  deps: CliDependencies;
  diagnostics: DiagnosticRecord[];
  delays: number[];
  stdout: () => string;
  stderr: () => string;
};

const makeHarness = (overrides: Partial<CliDependencies> = {}): Harness => {
  const diagnostics: DiagnosticRecord[] = [];
  const delays: number[] = [];
  let out = "";
  let err = "";
  const deps: CliDependencies = {
    paths,
    stdin: stdinOf(""),
    now: () => NOW,
    delay: (milliseconds) => {
      delays.push(milliseconds);
      return Promise.resolve();
    },
    diagnostics: (record) => {
      diagnostics.push(record);
    },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    discoverClaudeGhosttyTerminal: () => Promise.resolve("test-ghostty-terminal"),
    environment: {},
    ...overrides,
  };
  return { deps, diagnostics, delays, stdout: () => out, stderr: () => err };
};

const startEvent = (sessionId: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    hook_event_name: "SessionStart",
    session_id: sessionId,
    cwd: "/users/test/project-x",
    session_title: `Title for ${sessionId}`,
    ...extra,
  });

const initRegistry = (): void => {
  initializeDatabase(paths);
};

const listRows = (): ReturnType<typeof listSessions> => {
  const db = openRegistryDatabase(paths.database, "readonly");
  try {
    return listSessions(db);
  } finally {
    db.close();
  }
};

const projectedRows = (): ReturnType<typeof readProjection>["sessions"] => {
  const db = openRegistryDatabase(paths.database, "readonly");
  try {
    return readProjection(db).sessions;
  } finally {
    db.close();
  }
};

const sqliteError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

describe("init", () => {
  test("creates a version 18 database and stays silent on stdout", async () => {
    const harness = makeHarness();
    expect(await runCli(["init"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");

    const db = openRegistryDatabase(paths.database, "readonly");
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 18 });
    } finally {
      db.close();
    }

    // Re-running init is idempotent.
    expect(await runCli(["init"], harness.deps)).toBe(0);
  });

  test("returns nonzero when the existing schema is unsupported", async () => {
    initRegistry();
    const raw = new Database(paths.database);
    try {
      raw.exec("PRAGMA user_version = 99");
    } finally {
      raw.close();
    }

    const harness = makeHarness();
    expect(await runCli(["init"], harness.deps)).not.toBe(0);
    expect(harness.stderr()).not.toBe("");
    expect(harness.stdout()).toBe("");
  });
});

describe("event ingress", () => {
  test("applies valid native JSON to the registry and prints nothing", async () => {
    initRegistry();
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")) });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.diagnostics).toEqual([]);

    expect(listRows()).toEqual([
      {
        provider: "claude",
        sessionId: "s1",
        parentSessionId: null,
        status: "idle",
        title: "Title for s1",
        project: "project-x",
        logicalSlot: 1,
        ghosttyTerminalId: "test-ghostty-terminal",
        backgroundOutstanding: 0,
        transcriptPath: null,
        model: null,
        originKind: null,
        originRef: null,
        originSubagent: 0,
        unreadSince: null,
        openedAt: NOW,
        updatedAt: NOW,
      },
    ]);
  });

  test("keeps a Claude session working across Stop while a background shell is outstanding", async () => {
    initRegistry();
    const send = async (payload: Record<string, unknown>): Promise<void> => {
      const harness = makeHarness({ stdin: stdinOf(JSON.stringify({ session_id: "s1", ...payload })) });
      expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
      expect(harness.diagnostics).toEqual([]);
    };

    await send({ hook_event_name: "SessionStart" });
    await send({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "SENTINEL_BG_COMMAND", run_in_background: true },
    });
    expect(listRows()[0]).toMatchObject({ status: "working", backgroundOutstanding: 1 });

    // The launching turn ends: the live shell keeps the tile at working.
    await send({ hook_event_name: "Stop" });
    expect(listRows()[0]).toMatchObject({ status: "working", backgroundOutstanding: 1 });

    // A typed prompt turn that starts nothing new keeps working as well.
    await send({ hook_event_name: "UserPromptSubmit", prompt: "how we lookin" });
    await send({ hook_event_name: "Stop" });
    expect(listRows()[0]).toMatchObject({ status: "working", backgroundOutstanding: 1 });

    // The completion notification clears the flag; the wake turn's Stop idles.
    await send({ hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>b1</task-id>" });
    expect(listRows()[0]).toMatchObject({ status: "working", backgroundOutstanding: 0 });
    await send({ hook_event_name: "Stop" });
    expect(listRows()[0]).toMatchObject({ status: "idle", backgroundOutstanding: 0 });

    // Neither the command text nor the notification body reaches the registry.
    expect(JSON.stringify(listRows())).not.toContain("SENTINEL");
  });

  test("preserves resumed Kimi metadata when a prompt observes existing membership", async () => {
    initRegistry();
    const resumedStart = makeHarness({ stdin: stdinOf(startEvent("resumed-kimi")) });
    expect(await runCli(["event", "kimi"], resumedStart.deps)).toBe(0);

    const prompt = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "resumed-kimi",
          prompt: "SENTINEL_PROMPT_NEVER_STORED",
        }),
      ),
      now: () => LATER,
    });
    expect(await runCli(["event", "kimi"], prompt.deps)).toBe(0);
    expect(prompt.diagnostics).toEqual([]);
    expect(listRows()).toEqual([
      {
        provider: "kimi",
        sessionId: "resumed-kimi",
        parentSessionId: null,
        status: "working",
        title: "Title for resumed-kimi",
        project: "project-x",
        logicalSlot: 1,
        ghosttyTerminalId: null,
        backgroundOutstanding: 0,
        transcriptPath: null,
        model: null,
        originKind: null,
        originRef: null,
        originSubagent: 0,
        unreadSince: null,
        openedAt: NOW,
        updatedAt: LATER,
      },
    ]);
  });

  test("reassembles a payload split across many stdin chunks", async () => {
    initRegistry();
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1"), 7) });
    expect(await runCli(["event", "kimi"], harness.deps)).toBe(0);
    expect(listRows().map((row) => [row.provider, row.sessionId])).toEqual([["kimi", "s1"]]);
  });

  test("keeps a blank Kimi page off the grid while storing its model", async () => {
    initRegistry();
    const blankStart = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "SessionStart",
          session_id: "blank-kimi",
          cwd: "/users/test/project-x",
          source: "startup",
          model: "k3",
        }),
      ),
    });
    expect(await runCli(["event", "kimi"], blankStart.deps)).toBe(0);
    expect(blankStart.diagnostics).toEqual([]);
    // Registry membership begins at the eager start — and with it the model —
    // but an idle, never-unread row is projection-invisible, so an abandoned
    // blank page still never becomes a tile (it ages out via the prune).
    expect(listRows()).toEqual([
      {
        provider: "kimi",
        sessionId: "blank-kimi",
        parentSessionId: null,
        status: "idle",
        title: null,
        project: "project-x",
        logicalSlot: 1,
        ghosttyTerminalId: null,
        backgroundOutstanding: 0,
        transcriptPath: null,
        model: "k3",
        originKind: null,
        originRef: null,
        originSubagent: 0,
        unreadSince: null,
        openedAt: NOW,
        updatedAt: NOW,
      },
    ]);
    expect(projectedRows()).toEqual([]);

    const firstPrompt = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "blank-kimi",
          cwd: "/users/test/project-x",
          prompt: "SENTINEL_PROMPT_NEVER_STORED",
        }),
      ),
    });
    expect(await runCli(["event", "kimi"], firstPrompt.deps)).toBe(0);
    expect(firstPrompt.diagnostics).toEqual([]);
    expect(listRows()).toEqual([
      {
        provider: "kimi",
        sessionId: "blank-kimi",
        parentSessionId: null,
        status: "working",
        title: null,
        project: "project-x",
        logicalSlot: 1,
        ghosttyTerminalId: null,
        backgroundOutstanding: 0,
        transcriptPath: null,
        model: "k3",
        originKind: null,
        originRef: null,
        originSubagent: 0,
        unreadSince: null,
        openedAt: NOW,
        updatedAt: NOW,
      },
    ]);
    expect(projectedRows().map((session) => session.sessionId)).toEqual(["blank-kimi"]);

    const repeatedPrompt = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "blank-kimi",
          prompt: "SECOND_SENTINEL_PROMPT_NEVER_STORED",
        }),
      ),
      now: () => LATER,
    });
    expect(await runCli(["event", "kimi"], repeatedPrompt.deps)).toBe(0);
    expect(repeatedPrompt.diagnostics).toEqual([]);
    expect(listRows()).toEqual([
      {
        provider: "kimi",
        sessionId: "blank-kimi",
        parentSessionId: null,
        status: "working",
        title: null,
        project: "project-x",
        logicalSlot: 1,
        ghosttyTerminalId: null,
        backgroundOutstanding: 0,
        transcriptPath: null,
        model: "k3",
        originKind: null,
        originRef: null,
        originSubagent: 0,
        unreadSince: null,
        openedAt: NOW,
        updatedAt: LATER,
      },
    ]);
  });

  test("enriches only Claude SessionStart from the trusted native discoverer", async () => {
    initRegistry();
    const contexts: ClaudeGhosttyBindingContext[] = [];
    const harness = makeHarness({
      stdin: stdinOf(startEvent("bound", { ghosttyTerminalId: "payload-selected-terminal" })),
      environment: { TERM_PROGRAM: "ghostty" },
      parentPid: 4242,
      discoverClaudeGhosttyTerminal: (context) => {
        contexts.push(context);
        return Promise.resolve("terminal-bound");
      },
    });

    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(contexts).toEqual([{ termProgram: "ghostty", tmux: undefined, parentPid: 4242 }]);
    expect(listRows()[0]?.ghosttyTerminalId).toBe("terminal-bound");
    expect(harness.diagnostics).toEqual([]);
  });

  test("does not discover targets for non-Claude-start events or trust payload targets", async () => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "existing",
          title: null,
          project: null,
          ghosttyTerminalId: "existing-terminal",
          transcriptPath: null,
          model: null,
          observedAt: NOW,
        },
      ]);
    } finally {
      db.close();
    }
    let discoveries = 0;
    const discoverClaudeGhosttyTerminal = () => {
      discoveries += 1;
      return Promise.resolve("should-not-be-used");
    };
    const events: [string, string][] = [
      ["codex", startEvent("codex-start", { ghosttyTerminalId: "payload-selected-terminal" })],
      ["kimi", startEvent("kimi-start", { ghosttyTerminalId: "payload-selected-terminal" })],
      [
        "claude",
        JSON.stringify({
          hook_event_name: "PostToolUse",
          session_id: "existing",
          ghosttyTerminalId: "payload-selected-terminal",
        }),
      ],
      [
        "claude",
        JSON.stringify({
          hook_event_name: "SubagentStart",
          session_id: "existing",
          agent_id: "child",
          ghosttyTerminalId: "payload-selected-terminal",
        }),
      ],
    ];

    for (const [provider, input] of events) {
      const harness = makeHarness({
        stdin: stdinOf(input),
        discoverClaudeGhosttyTerminal,
      });
      expect(await runCli(["event", provider], harness.deps)).toBe(0);
      expect(harness.diagnostics).toEqual([]);
    }

    expect(discoveries).toBe(0);
    expect(listRows().map((row) => [row.provider, row.sessionId, row.ghosttyTerminalId])).toEqual([
      ["claude", "existing", "existing-terminal"],
      ["codex", "codex-start", null],
      ["kimi", "kimi-start", null],
      ["claude", "child", null],
    ]);
  });

  test("stores a null target and reports an unbound Claude terminal when discovery returns null", async () => {
    initRegistry();
    const harness = makeHarness({
      stdin: stdinOf(startEvent("unbound")),
      discoverClaudeGhosttyTerminal: () => Promise.resolve(null),
    });

    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(listRows()[0]?.ghosttyTerminalId).toBeNull();
    expect(harness.diagnostics).toEqual([
      {
        timestamp: NOW,
        component: "cli",
        code: "claude_terminal_unbound",
        provider: "claude",
        sessionId: "unbound",
      },
    ]);
  });

  test("stores a null target and reports an unbound Claude terminal when discovery rejects", async () => {
    initRegistry();
    const harness = makeHarness({
      stdin: stdinOf(startEvent("unbound")),
      discoverClaudeGhosttyTerminal: () => Promise.reject(new Error("discovery failed")),
    });

    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(listRows()[0]?.ghosttyTerminalId).toBeNull();
    expect(harness.diagnostics).toEqual([
      {
        timestamp: NOW,
        component: "cli",
        code: "claude_terminal_unbound",
        provider: "claude",
        sessionId: "unbound",
      },
    ]);
  });

  test("event stamps paseo origin from PASEO_AGENT_ID at SessionStart", async () => {
    initRegistry();
    const harness = makeHarness({
      environment: { PASEO_AGENT_ID: "agent-xyz" },
      stdin: stdinOf(startEvent("s1")),
    });

    expect(await runCli(["event", "kimi"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([]);
    expect(listRows()[0]).toMatchObject({ originKind: "paseo", originRef: "agent-xyz" });
  });

  test("event stamps roborev origin from ROBOREV_SPAWN at SessionStart", async () => {
    initRegistry();
    const harness = makeHarness({
      environment: { ROBOREV_SPAWN: "shim" },
      stdin: stdinOf(startEvent("s1")),
    });

    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([]);
    expect(listRows()[0]).toMatchObject({ originKind: "roborev", originRef: "shim" });
  });

  test("the roborev marker outranks stale Paseo and terminal markers inherited by the daemon", async () => {
    initRegistry();
    const harness = makeHarness({
      environment: { ROBOREV_SPAWN: "shim", PASEO_AGENT_ID: "agent-xyz", TERM_PROGRAM: "ghostty" },
      stdin: stdinOf(startEvent("s1")),
    });

    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ originKind: "roborev", originRef: "shim" });
  });

  test("event stamps terminal origin from TERM_PROGRAM when no Paseo marker", async () => {
    initRegistry();
    const harness = makeHarness({
      environment: { TERM_PROGRAM: "ghostty" },
      stdin: stdinOf(startEvent("s1")),
    });

    expect(await runCli(["event", "kimi"], harness.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ originKind: "terminal", originRef: "ghostty" });
  });

  test("event stamps no origin when no markers", async () => {
    initRegistry();
    const harness = makeHarness({ environment: {}, stdin: stdinOf(startEvent("s1")) });
    expect(await runCli(["event", "kimi"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([]);
    expect(listRows()[0]).toMatchObject({ originKind: null, originRef: null });
  });

  test("event stamps the same origin on a late-joining SessionObserved row", async () => {
    initRegistry();
    const harness = makeHarness({
      environment: { PASEO_AGENT_ID: "agent-xyz" },
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "late-join",
          cwd: "/users/test/project-x",
          prompt: "SENTINEL_PROMPT_NEVER_STORED",
        }),
      ),
    });

    expect(await runCli(["event", "kimi"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([]);
    expect(listRows()[0]).toMatchObject({ originKind: "paseo", originRef: "agent-xyz" });
  });

  test("event refreshes origin on an existing row when an observed prompt carries markers", async () => {
    initRegistry();
    // A start without markers leaves the existing row origin-unknown.
    const plainStart = makeHarness({ stdin: stdinOf(startEvent("s1")) });
    expect(await runCli(["event", "kimi"], plainStart.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ originKind: null, originRef: null });

    // A later prompt in a terminal late-joins nothing (the row exists) but
    // its fresh origin evidence replaces the unknown one.
    const prompt = makeHarness({
      environment: { TERM_PROGRAM: "ghostty" },
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "s1",
          cwd: "/users/test/project-x",
          prompt: "SENTINEL_PROMPT_NEVER_STORED",
        }),
      ),
    });
    expect(await runCli(["event", "kimi"], prompt.deps)).toBe(0);
    expect(prompt.diagnostics).toEqual([]);

    // The refreshed origin is visible through the read-only listing path.
    const lister = makeHarness();
    expect(await runCli(["sessions", "list"], lister.deps)).toBe(0);
    expect(lister.stderr()).toBe("");
    expect(JSON.parse(lister.stdout())).toMatchObject([
      { provider: "kimi", sessionId: "s1", originKind: "terminal", originRef: "ghostty" },
    ]);
  });

  test("keeps the stamped origin through the Claude ghostty terminal enrichment", async () => {
    initRegistry();
    const harness = makeHarness({
      environment: { PASEO_AGENT_ID: "agent-xyz", TERM_PROGRAM: "ghostty" },
      stdin: stdinOf(startEvent("s1")),
    });

    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([]);
    expect(listRows()[0]).toMatchObject({
      originKind: "paseo",
      originRef: "agent-xyz",
      ghosttyTerminalId: "test-ghostty-terminal",
    });
  });

  test("late-joins a row from UserPromptSubmit when SessionStart was missed", async () => {
    // A prompt proves membership: sessions whose start hook never fired (or
    // whose row was pruned) reappear instead of staying invisible forever.
    initRegistry();
    const harness = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "s1",
          cwd: "/users/test/project-x",
          prompt: "SENTINEL_PROMPT_NEVER_STORED",
        }),
      ),
    });
    expect(await runCli(["event", "codex"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(listRows()).toEqual([
      {
        provider: "codex",
        sessionId: "s1",
        parentSessionId: null,
        status: "working",
        title: null,
        project: "project-x",
        logicalSlot: 1,
        ghosttyTerminalId: null,
        backgroundOutstanding: 0,
        transcriptPath: null,
        model: null,
        originKind: null,
        originRef: null,
        originSubagent: 0,
        unreadSince: null,
        openedAt: NOW,
        updatedAt: NOW,
      },
    ]);
  });

  test("keeps a finished Codex card on the board across a compaction SessionStart", async () => {
    // Codex re-fires SessionStart with source "compact" after summarizing a
    // live thread. Treating it as a new life reset the row to idle and cleared
    // its done/unread ledgers, so the finished card dropped off the board
    // until work resumed. Compaction must leave the recorded lifecycle intact.
    initRegistry();
    const send = async (payload: Record<string, unknown>): Promise<void> => {
      const harness = makeHarness({
        stdin: stdinOf(JSON.stringify({ session_id: "codex-compact", cwd: "/users/test/project-x", ...payload })),
      });
      expect(await runCli(["event", "codex"], harness.deps)).toBe(0);
      expect(harness.diagnostics).toEqual([]);
    };

    await send({ hook_event_name: "SessionStart", source: "startup" });
    await send({ hook_event_name: "Stop" });
    expect(listRows()[0]).toMatchObject({ status: "idle", unreadSince: NOW });
    expect(projectedRows().map((session) => session.sessionId)).toEqual(["codex-compact"]);

    await send({ hook_event_name: "SessionStart", source: "compact" });

    // Still idle with its finished result intact — the card does not drop.
    expect(listRows()[0]).toMatchObject({ status: "idle", unreadSince: NOW });
    expect(projectedRows().map((session) => session.sessionId)).toEqual(["codex-compact"]);
  });

  test("returns zero with an invalid_input diagnostic for malformed JSON", async () => {
    initRegistry();
    const harness = makeHarness({ stdin: stdinOf('{"hook_event_name":"SessionStart",') });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.diagnostics).toEqual([
      { timestamp: NOW, component: "cli", code: "invalid_input", provider: "claude" },
    ]);
    expect(listRows()).toEqual([]);
  });

  test("returns zero with an invalid_input diagnostic for non-object JSON", async () => {
    initRegistry();
    const harness = makeHarness({ stdin: stdinOf('["not","an","object"]') });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([
      { timestamp: NOW, component: "cli", code: "invalid_input", provider: "claude" },
    ]);
  });

  test("accepts exactly 65,536 stdin bytes and rejects 65,537", async () => {
    initRegistry();
    const prefix = '{"hook_event_name":"SessionStart","session_id":"s1","title":"';
    const suffix = '"}';
    const exact = `${prefix}${"x".repeat(MAX_STDIN_BYTES - prefix.length - suffix.length)}${suffix}`;
    expect(new TextEncoder().encode(exact).byteLength).toBe(MAX_STDIN_BYTES);

    const withinLimit = makeHarness({ stdin: stdinOf(exact) });
    expect(await runCli(["event", "claude"], withinLimit.deps)).toBe(0);
    expect(withinLimit.diagnostics).toEqual([]);
    expect(listRows()).toHaveLength(1);

    const overLimit = makeHarness({ stdin: stdinOf(`${exact.slice(0, -2)}x"}`) });
    expect(new TextEncoder().encode(`${exact.slice(0, -2)}x"}`).byteLength).toBe(MAX_STDIN_BYTES + 1);
    expect(await runCli(["event", "claude"], overLimit.deps)).toBe(0);
    expect(overLimit.stdout()).toBe("");
    expect(overLimit.diagnostics).toEqual([
      { timestamp: NOW, component: "cli", code: "payload_too_large", provider: "claude" },
    ]);
  });

  test("accepts a realistic over-64KB Codex tool payload that used to be dropped", async () => {
    initRegistry();
    // Codex's apply_patch embeds the whole patch in tool_input; file writes
    // routinely exceed the old 65,536-byte cap (observed: 80,081 bytes).
    const toolPayload = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "codex-large-1",
      cwd: "/users/test/project-x",
      transcript_path: "/users/test/.codex/sessions/rollout.jsonl",
      model: "gpt-6.1-sol",
      tool_name: "apply_patch",
      tool_input: { patch: "Z".repeat(80_000) },
    });
    expect(new TextEncoder().encode(toolPayload).byteLength).toBeGreaterThan(65_536);

    // A large prompt late-joins and registers the session...
    const promptPayload = JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: "codex-large-1",
      cwd: "/users/test/project-x",
      transcript_path: "/users/test/.codex/sessions/rollout.jsonl",
      model: "gpt-6.1-sol",
      prompt: "P".repeat(80_000),
    });
    expect(new TextEncoder().encode(promptPayload).byteLength).toBeGreaterThan(65_536);
    const register = makeHarness({ stdin: stdinOf(promptPayload) });
    expect(await runCli(["event", "codex"], register.deps)).toBe(0);
    expect(register.diagnostics).toEqual([]);
    expect(listRows()).toHaveLength(1);

    // ...and a large tool event updates it instead of being silently dropped.
    const tool = makeHarness({ stdin: stdinOf(toolPayload) });
    expect(await runCli(["event", "codex"], tool.deps)).toBe(0);
    expect(tool.diagnostics).toEqual([]);
    expect(listRows()).toHaveLength(1);
    expect(listRows()[0]).toMatchObject({ provider: "codex", sessionId: "codex-large-1", status: "working" });
  });

  test("stops reading stdin as soon as the byte cap is exceeded", async () => {
    initRegistry();
    let pulls = 0;
    const chunk = new Uint8Array(MAX_STDIN_BYTES);
    const stdin = (async function* () {
      pulls += 1;
      yield chunk;
      pulls += 1;
      yield chunk;
      pulls += 1;
      yield chunk;
    })();
    const harness = makeHarness({ stdin });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.diagnostics.map((record) => record.code)).toEqual(["payload_too_large"]);
    // The second chunk crosses the cap; the third chunk is never pulled.
    expect(pulls).toBe(2);
  });

  test("returns zero for unsupported or missing providers without touching stdin", async () => {
    initRegistry();
    let pulled = false;
    const stdin = (async function* () {
      pulled = true;
      yield new Uint8Array(1);
    })();

    const unsupported = makeHarness({ stdin });
    expect(await runCli(["event", "bogus"], unsupported.deps)).toBe(0);
    expect(unsupported.stdout()).toBe("");
    expect(unsupported.diagnostics).toEqual([
      { timestamp: NOW, component: "cli", code: "unsupported_provider", provider: "bogus" },
    ]);

    const missing = makeHarness({ stdin });
    expect(await runCli(["event"], missing.deps)).toBe(0);
    expect(missing.diagnostics).toEqual([{ timestamp: NOW, component: "cli", code: "unsupported_provider" }]);
    expect(pulled).toBe(false);
  });

  test.each(["pi", "omp", "zcode", "deepseek", "grok", "qwen", "evener"] as const)(
    "event %s is accepted",
    async (provider) => {
      initRegistry();
      const harness = makeHarness({
        stdin: stdinOf(JSON.stringify({ hook_event_name: "Stop", session_id: `${provider}-1` })),
      });

      expect(await runCli(["event", provider], harness.deps)).toBe(0);
      expect(harness.diagnostics).toEqual([]);
    },
  );

  test("usage lists every provider key", async () => {
    const harness = makeHarness();

    expect(await runCli(["bogus-command"], harness.deps)).toBe(1);
    expect(harness.stderr()).toContain("event <claude|codex|kimi|pi|omp|zcode|deepseek|grok|qwen|evener|agy>");
  });

  test("event agy emits exact {}\\n on stdout and empty stderr across every exit path while non-agy stays silent", async () => {
    initRegistry();

    const emptyAgy = makeHarness({ stdin: stdinOf("{}") });
    expect(await runCli(["event", "agy"], emptyAgy.deps)).toBe(0);
    expect(emptyAgy.stdout()).toBe("{}\n");
    expect(emptyAgy.stderr()).toBe("");
    expect(emptyAgy.diagnostics).toEqual([]);

    const badJson = makeHarness({ stdin: stdinOf("{not-json") });
    expect(await runCli(["event", "agy"], badJson.deps)).toBe(0);
    expect(badJson.stdout()).toBe("{}\n");
    expect(badJson.stderr()).toBe("");
    expect(badJson.diagnostics.map((d) => d.code)).toEqual(["invalid_input"]);

    const nonObject = makeHarness({ stdin: stdinOf(JSON.stringify("not-an-object")) });
    expect(await runCli(["event", "agy"], nonObject.deps)).toBe(0);
    expect(nonObject.stdout()).toBe("{}\n");
    expect(nonObject.stderr()).toBe("");
    expect(nonObject.diagnostics.map((d) => d.code)).toEqual(["invalid_input"]);

    const oversize = makeHarness({ stdin: stdinOf("x".repeat(MAX_STDIN_BYTES + 1)) });
    expect(await runCli(["event", "agy"], oversize.deps)).toBe(0);
    expect(oversize.stdout()).toBe("{}\n");
    expect(oversize.stderr()).toBe("");
    expect(oversize.diagnostics.map((d) => d.code)).toEqual(["payload_too_large"]);

    const extraArgs = makeHarness({ stdin: stdinOf("{}") });
    expect(await runCli(["event", "agy", "extra"], extraArgs.deps)).toBe(0);
    expect(extraArgs.stdout()).toBe("{}\n");
    expect(extraArgs.stderr()).toBe("");
    expect(extraArgs.diagnostics.map((d) => d.code)).toEqual(["invalid_input"]);

    const dbThrows = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: "conv-1",
          hook_event_name: "SessionStart",
          session_id: "conv-1",
        }),
      ),
      openDatabase: () => {
        throw new Error("boom");
      },
    });
    expect(await runCli(["event", "agy"], dbThrows.deps)).toBe(0);
    expect(dbThrows.stdout()).toBe("{}\n");
    expect(dbThrows.stderr()).toBe("");
    expect(dbThrows.diagnostics.map((d) => d.code)).toEqual(["internal_error"]);

    const preAskQuestion = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-1",
          toolCall: { id: "t1", name: "ask_question", args: {} },
        }),
      ),
      openDatabase: () => {
        throw new Error("boom");
      },
    });
    expect(await runCli(["event", "agy"], preAskQuestion.deps)).toBe(0);
    expect(preAskQuestion.stdout()).toBe('{"decision":"allow"}\n');
    expect(preAskQuestion.stderr()).toBe("");
    expect(preAskQuestion.diagnostics.map((d) => d.code)).toEqual(["internal_error"]);

    const preOtherTool = makeHarness({
      stdin: stdinOf(
        JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-1",
          toolCall: { id: "t2", name: "run_command", args: {} },
        }),
      ),
    });
    expect(await runCli(["event", "agy"], preOtherTool.deps)).toBe(0);
    expect(preOtherTool.stdout()).toBe("{}\n");
    expect(preOtherTool.stderr()).toBe("");

    const claudeEmpty = makeHarness({ stdin: stdinOf("{}") });
    expect(await runCli(["event", "claude"], claudeEmpty.deps)).toBe(0);
    expect(claudeEmpty.stdout()).toBe("");
    expect(claudeEmpty.stderr()).toBe("");
  });

  test("resolves scrubbed agy subagent parentage, root fallback, and agentName from product conversation_summaries.db at hook time", async () => {
    initRegistry();
    const productRoot = join(tempHome, ".gemini", "antigravity");
    mkdirSync(productRoot, { recursive: true });
    const summaryDbPath = join(productRoot, "conversation_summaries.db");
    const summaryDb = new Database(summaryDbPath, { create: true, readwrite: true });
    try {
      summaryDb.exec("PRAGMA journal_mode = WAL");
      summaryDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          agent_name TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      summaryDb.run(
        "INSERT INTO conversation_summaries (conversation_id, agent_name, parent_conversation_id) VALUES (?, ?, ?)",
        ["coord-1", "", ""],
      );
      summaryDb.run(
        "INSERT INTO conversation_summaries (conversation_id, agent_name, parent_conversation_id) VALUES (?, ?, ?)",
        ["worker-1", "worker", "coord-1"],
      );
      summaryDb.run(
        "INSERT INTO conversation_summaries (conversation_id, agent_name, parent_conversation_id) VALUES (?, ?, ?)",
        ["helper-1", "research", "worker-1"],
      );
    } finally {
      summaryDb.close();
    }

    const transcriptFor = (id: string): string =>
      join(productRoot, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
    const env = { PASEO_AGENT_ID: "paseo-parent" };

    // Register primary coord-1 under Paseo.
    await runCli(
      ["event", "agy"],
      makeHarness({
        environment: env,
        stdin: stdinOf(
          JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "coord-1",
            transcriptPath: transcriptFor("coord-1"),
            modelName: "gemini-4-carbon-high",
            cwd: "/Users/test/dealerboard",
          }),
        ),
      }).deps,
    );

    // Subagent helper-1 arrives with scrubbed HookArgsCommon (no parentConversationId, rootConversationId, or agentName),
    // and intermediate worker-1 is unregistered so rootConversationId fallback to coord-1 is required.
    await runCli(
      ["event", "agy"],
      makeHarness({
        environment: env,
        stdin: stdinOf(
          JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "helper-1",
            transcriptPath: transcriptFor("helper-1"),
            modelName: "gemini-4-carbon-high",
            cwd: "/Users/test/dealerboard",
          }),
        ),
      }).deps,
    );

    expect(listRows()).toMatchObject([
      {
        provider: "agy",
        sessionId: "coord-1",
        parentSessionId: null,
        logicalSlot: 1,
        originKind: "paseo",
        originRef: "paseo-parent",
      },
      {
        provider: "agy",
        sessionId: "helper-1",
        parentSessionId: "coord-1",
        logicalSlot: null,
        title: "research",
        status: "working",
        originKind: null,
        originRef: null,
      },
    ]);
    expect(projectedRows()).toMatchObject([{ sessionId: "coord-1", descendantCount: 1 }]);

    // When helper-1 stops with fullyIdle: true, it deletes cleanly via SubagentStop instead of stranding an idle slat.
    await runCli(
      ["event", "agy"],
      makeHarness({
        environment: env,
        now: () => LATER,
        stdin: stdinOf(
          JSON.stringify({
            hookEventName: "Stop",
            conversationId: "helper-1",
            transcriptPath: transcriptFor("helper-1"),
            fullyIdle: true,
            terminationReason: "NO_TOOL_CALL",
          }),
        ),
      }).deps,
    );

    expect(listRows().map((row) => row.sessionId)).toEqual(["coord-1"]);
  });

  test("returns zero for extra event arguments", async () => {
    initRegistry();
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")) });
    expect(await runCli(["event", "claude", "extra"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([
      { timestamp: NOW, component: "cli", code: "invalid_input", provider: "claude" },
    ]);
    expect(listRows()).toEqual([]);
  });

  test("returns zero with a missing_database diagnostic and never creates the file", async () => {
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")) });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.diagnostics).toEqual([
      {
        timestamp: NOW,
        component: "cli",
        code: "missing_database",
        provider: "claude",
        sessionId: "s1",
      },
    ]);
    expect(existsSync(paths.database)).toBe(false);
  });

  test("returns zero with an unsupported_schema diagnostic for a future user_version", async () => {
    initRegistry();
    const raw = new Database(paths.database);
    try {
      raw.exec("PRAGMA user_version = 99");
    } finally {
      raw.close();
    }

    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")) });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.diagnostics).toEqual([
      {
        timestamp: NOW,
        component: "cli",
        code: "unsupported_schema",
        provider: "claude",
        sessionId: "s1",
      },
    ]);
  });
});

describe("event contention retry", () => {
  const busyError = (): Error & { code: string } => sqliteError("SQLITE_BUSY", "database is locked");

  test("retries once after a 25 ms delay and applies on the second attempt", async () => {
    initRegistry();
    let applyCalls = 0;
    const applyEvents: typeof applyRegistryEvents = (db, events) => {
      applyCalls += 1;
      if (applyCalls === 1) {
        throw busyError();
      }
      return applyRegistryEvents(db, events);
    };
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")), applyEvents });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(applyCalls).toBe(2);
    expect(harness.delays).toEqual([25]);
    expect(harness.diagnostics).toEqual([]);
    expect(listRows().map((row) => row.sessionId)).toEqual(["s1"]);
  });

  test("gives up after the second busy failure with a sqlite_busy diagnostic", async () => {
    initRegistry();
    let applyCalls = 0;
    const applyEvents: typeof applyRegistryEvents = () => {
      applyCalls += 1;
      throw busyError();
    };
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")), applyEvents });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(applyCalls).toBe(2);
    expect(harness.delays).toEqual([25]);
    expect(harness.diagnostics).toEqual([
      {
        timestamp: NOW,
        component: "cli",
        code: "sqlite_busy",
        provider: "claude",
        sessionId: "s1",
      },
    ]);
    expect(listRows()).toEqual([]);
  });

  test("does not retry non-contention failures", async () => {
    initRegistry();
    let applyCalls = 0;
    const applyEvents: typeof applyRegistryEvents = () => {
      applyCalls += 1;
      throw sqliteError("SQLITE_CONSTRAINT", "constraint failed");
    };
    const harness = makeHarness({ stdin: stdinOf(startEvent("s1")), applyEvents });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(applyCalls).toBe(1);
    expect(harness.delays).toEqual([]);
    expect(harness.diagnostics).toEqual([
      {
        timestamp: NOW,
        component: "cli",
        code: "internal_error",
        provider: "claude",
        sessionId: "s1",
      },
    ]);
  });
});

describe("diagnostic records", () => {
  test("contain only timestamp, component, code, provider, and bounded session ID", async () => {
    initRegistry();
    const harness = makeHarness({ stdin: stdinOf("not json") });
    await runCli(["event", "claude"], harness.deps);
    await runCli(["event", "bogus"], harness.deps);

    const missingDbPaths = resolveAppPaths(join(tempHome, "nested", "missing"));
    const missingDb = makeHarness({
      paths: missingDbPaths,
      stdin: stdinOf(startEvent("s1")),
    });
    await runCli(["event", "claude"], missingDb.deps);

    const records = [...harness.diagnostics, ...missingDb.diagnostics];
    expect(records.length).toBe(3);
    for (const record of records) {
      for (const key of Object.keys(record)) {
        expect(DIAGNOSTIC_KEYS.has(key)).toBe(true);
      }
      expect(record.timestamp).toBe(NOW);
      expect(record.component).toBe("cli");
      if (record.sessionId !== undefined) {
        expect(Array.from(record.sessionId).length).toBeLessThanOrEqual(256);
      }
    }
  });

  test("file diagnostics never contain raw payload sentinels or caught error text", async () => {
    initRegistry();
    const fileDiagnostics = createFileDiagnostics(paths.logsDirectory);

    const malformed = makeHarness({
      diagnostics: fileDiagnostics,
      stdin: stdinOf('{"session_id":"s1","prompt":"SENTINEL_RAW_PAYLOAD",'),
    });
    expect(await runCli(["event", "claude"], malformed.deps)).toBe(0);

    const busyWithSentinel = makeHarness({
      diagnostics: fileDiagnostics,
      stdin: stdinOf(startEvent("s2")),
      applyEvents: () => {
        throw sqliteError("SQLITE_BUSY", "database is locked by SENTINEL_ERROR_TEXT");
      },
    });
    expect(await runCli(["event", "claude"], busyWithSentinel.deps)).toBe(0);

    const logFile = join(paths.logsDirectory, "cli.log");
    const content = readFileSync(logFile, "utf8");
    expect(content).toContain("invalid_input");
    expect(content).toContain("sqlite_busy");
    expect(content).not.toContain("SENTINEL");

    // Every line stays one bounded JSON record of allowlisted keys.
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        expect(DIAGNOSTIC_KEYS.has(key)).toBe(true);
      }
    }
  });

  test("a clean event run writes no diagnostic file content", async () => {
    initRegistry();
    const fileDiagnostics = createFileDiagnostics(paths.logsDirectory);
    const harness = makeHarness({
      diagnostics: fileDiagnostics,
      stdin: stdinOf(startEvent("s1", { prompt: "SENTINEL_FIELD" })),
    });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    const logFile = join(paths.logsDirectory, "cli.log");
    if (existsSync(logFile)) {
      expect(readFileSync(logFile, "utf8")).not.toContain("SENTINEL");
    }
  });

  test("rotates component.log to component.log.1 before an append would exceed 256 KiB", () => {
    mkdirSync(paths.logsDirectory, { recursive: true });
    const logFile = join(paths.logsDirectory, "cli.log");
    const rotated = join(paths.logsDirectory, "cli.log.1");
    writeFileSync(logFile, "x".repeat(256 * 1024 - 10));

    const sink = createFileDiagnostics(paths.logsDirectory);
    sink({ timestamp: NOW, component: "cli", code: "invalid_input", provider: "claude" });

    expect(statSync(rotated).size).toBe(256 * 1024 - 10);
    expect(statSync(logFile).size).toBeLessThan(256 * 1024);
    expect(JSON.parse(readFileSync(logFile, "utf8").trim())).toEqual({
      timestamp: NOW,
      component: "cli",
      code: "invalid_input",
      provider: "claude",
    });
  });

  test("file diagnostics create the logs directory when init never ran", async () => {
    const harness = makeHarness({
      diagnostics: createFileDiagnostics(paths.logsDirectory),
      stdin: stdinOf(startEvent("s1")),
    });
    expect(await runCli(["event", "claude"], harness.deps)).toBe(0);
    expect(harness.diagnostics).toEqual([]);
    const content = readFileSync(join(paths.logsDirectory, "cli.log"), "utf8");
    expect(content).toContain("missing_database");
    expect(existsSync(paths.database)).toBe(false);
  });
});

describe("sessions commands", () => {
  type ActivationExecution = { file: string; args: string[] };
  type ActivationOverrides = {
    environment?: Readonly<Record<string, string | undefined>>;
    resolveEvenerHubEndpoints?: (...args: never[]) => unknown;
    evenerSessionUrl?: (...args: never[]) => unknown;
    executeFile?: (file: string, args: readonly string[]) => Promise<void>;
  };

  const makeActivationHarness = (overrides: ActivationOverrides = {}) => {
    const executions: ActivationExecution[] = [];
    let databaseOpens = 0;
    const harness = makeHarness();
    Object.assign(harness.deps, {
      openDatabase: (() => {
        databaseOpens += 1;
        throw sqliteError("SQLITE_CANTOPEN", "database unavailable");
      }) as CliDependencies["openDatabase"],
      executeFile: async (file: string, args: readonly string[]) => {
        executions.push({ file, args: [...args] });
      },
      ...overrides,
    });
    return { harness, executions, databaseOpens: () => databaseOpens };
  };

  test("sessions activate evener opens the exact token-free session URL without opening the database", async () => {
    const { harness, executions, databaseOpens } = makeActivationHarness();

    expect(await runCli(["sessions", "activate", "evener", "session-a"], harness.deps)).toBe(0);
    expect(executions).toEqual([
      {
        file: "/usr/bin/open",
        args: ["-u", "http://127.0.0.1:9180/s/local%3Asession-a"],
      },
    ]);
    expect(databaseOpens()).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.stderr()).toBe("");
  });

  test("sessions activate evener uses the configured hub port", async () => {
    const { harness, executions } = makeActivationHarness({
      environment: { EVENER_HUB_ADDR: "127.0.0.1:9777" },
    });

    expect(await runCli(["sessions", "activate", "evener", "session-a"], harness.deps)).toBe(0);
    expect(executions).toEqual([
      {
        file: "/usr/bin/open",
        args: ["-u", "http://127.0.0.1:9777/s/local%3Asession-a"],
      },
    ]);
  });

  test("sessions activate evener rejects malformed grammar without executing a process", async () => {
    for (const args of [
      ["sessions", "activate", "codex", "session-a"],
      ["sessions", "activate", "evener"],
      ["sessions", "activate", "evener", "session-a", "extra"],
      ["sessions", "activate", "evener", "\nunsafe"],
    ]) {
      const { harness, executions, databaseOpens } = makeActivationHarness();
      expect(await runCli(args, harness.deps)).toBe(1);
      expect(harness.stderr()).not.toBe("");
      expect(harness.stderr().length).toBeLessThanOrEqual(1024);
      expect(harness.stdout()).toBe("");
      expect(executions).toEqual([]);
      expect(databaseOpens()).toBe(0);
    }
  });

  test("sessions activate evener reports endpoint, identity, spawn, and exit failures without fallback", async () => {
    const cases: ActivationOverrides[] = [
      { resolveEvenerHubEndpoints: () => null },
      { evenerSessionUrl: () => null },
      { executeFile: () => Promise.reject(new Error("executor rejection sentinel")) },
      { executeFile: () => Promise.reject(new Error("child process failed sentinel")) },
    ];

    for (const overrides of cases) {
      const { harness, executions, databaseOpens } = makeActivationHarness(overrides);
      expect(await runCli(["sessions", "activate", "evener", "session-a"], harness.deps)).toBe(1);
      expect(harness.stderr()).toBe("sessions activate failed\n");
      expect(harness.stdout()).toBe("");
      expect(executions).toEqual([]);
      expect(databaseOpens()).toBe(0);
    }
  });

  const seed = (): void => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      const at = (second: number): string => `2026-08-06T00:00:${String(second).padStart(2, "0")}.000Z`;
      const events: RegistryEvent[] = [
        {
          kind: "SessionStart",
          provider: "kimi",
          sessionId: "b",
          title: "B",
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: at(1),
        },
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "a",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: at(2),
        },
        {
          kind: "SubagentStart",
          provider: "claude",
          sessionId: "c2",
          parentSessionId: "a",
          title: null,
          project: null,
          model: null,
          observedAt: at(3),
        },
        {
          kind: "SubagentStart",
          provider: "claude",
          sessionId: "c1",
          parentSessionId: "a",
          title: null,
          project: null,
          model: null,
          observedAt: at(4),
        },
      ];
      applyRegistryEvents(db, events);
    } finally {
      db.close();
    }
  };

  test("sessions list prints ActiveSession JSON ordered by slot then identity", async () => {
    seed();
    const harness = makeHarness();
    expect(await runCli(["sessions", "list"], harness.deps)).toBe(0);
    expect(harness.stderr()).toBe("");
    const listed = JSON.parse(harness.stdout()) as {
      provider: string;
      sessionId: string;
      parentSessionId: string | null;
      logicalSlot: number | null;
      ghosttyTerminalId: string | null;
    }[];
    expect(
      listed.map((row) => [row.provider, row.sessionId, row.parentSessionId, row.logicalSlot, row.ghosttyTerminalId]),
    ).toEqual([
      ["kimi", "b", null, 1, null],
      ["claude", "a", null, 2, null],
      ["claude", "c1", "a", null, null],
      ["claude", "c2", "a", null, null],
    ]);
  });

  test("sessions list prints an empty array for an empty registry", async () => {
    initRegistry();
    const harness = makeHarness();
    expect(await runCli(["sessions", "list"], harness.deps)).toBe(0);
    expect(JSON.parse(harness.stdout())).toEqual([]);
  });

  test("sessions list returns nonzero when the database is missing or unsupported", async () => {
    const missing = makeHarness();
    expect(await runCli(["sessions", "list"], missing.deps)).not.toBe(0);
    expect(missing.stdout()).toBe("");
    expect(missing.stderr()).not.toBe("");

    initRegistry();
    const raw = new Database(paths.database);
    try {
      raw.exec("PRAGMA user_version = 99");
    } finally {
      raw.close();
    }
    const unsupported = makeHarness();
    expect(await runCli(["sessions", "list"], unsupported.deps)).not.toBe(0);
    expect(unsupported.stdout()).toBe("");
    expect(unsupported.stderr()).not.toBe("");
  });

  test("sessions clear removes one identity with its descendants and is idempotent", async () => {
    seed();
    const harness = makeHarness();
    expect(await runCli(["sessions", "clear", "claude", "a"], harness.deps)).toBe(0);
    expect(listRows().map((row) => [row.provider, row.sessionId])).toEqual([["kimi", "b"]]);

    expect(await runCli(["sessions", "clear", "claude", "a"], harness.deps)).toBe(0);
    expect(listRows().map((row) => row.sessionId)).toEqual(["b"]);
  });

  test("sessions clear-all empties the registry", async () => {
    seed();
    const harness = makeHarness();
    expect(await runCli(["sessions", "clear-all"], harness.deps)).toBe(0);
    expect(listRows()).toEqual([]);
  });

  test("sessions prune deletes only sessions older than the age cutoff", async () => {
    seed();
    // Seeds are timestamped 2026-08-06; a clock a day later ages them all out.
    const harness = makeHarness({ now: () => "2026-08-07T00:00:00.000Z" });
    expect(await runCli(["sessions", "prune", "1"], harness.deps)).toBe(0);
    expect(harness.stderr()).toBe("");
    expect(harness.stdout()).toBe("pruned 2 sessions\n");
    expect(listRows()).toEqual([]);
  });

  test("sessions prune defaults to 24 hours and keeps fresh sessions", async () => {
    seed();
    const harness = makeHarness();
    expect(await runCli(["sessions", "prune"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("pruned 0 sessions\n");
    expect(listRows()).toHaveLength(4);

    // A tree whose rows are all two days old goes — a stale parent is kept
    // only while some descendant is still inside the lease; the fresh tree
    // stays.
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      db.run("UPDATE active_sessions SET updated_at = ? WHERE provider = 'claude'", ["2026-08-04T00:00:00.000Z"]);
    } finally {
      db.close();
    }
    const later = makeHarness();
    expect(await runCli(["sessions", "prune"], later.deps)).toBe(0);
    expect(later.stdout()).toBe("pruned 1 session\n");
    expect(listRows().map((row) => [row.provider, row.sessionId])).toEqual([["kimi", "b"]]);
  });

  test("sessions prune zero clears everything and rejects malformed usage", async () => {
    seed();
    const harness = makeHarness({ now: () => "2026-08-07T00:00:00.000Z" });
    expect(await runCli(["sessions", "prune", "0"], harness.deps)).toBe(0);
    expect(listRows()).toEqual([]);

    for (const args of [
      ["sessions", "prune", "banana"],
      ["sessions", "prune", "-1"],
      ["sessions", "prune", "1", "extra"],
    ]) {
      const bad = makeHarness();
      expect(await runCli(args, bad.deps)).not.toBe(0);
      expect(bad.stderr()).not.toBe("");
    }
  });

  test("sessions prune skips trees holding an unviewed result", async () => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "unviewed",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: "2026-08-01T00:00:00.000Z",
        },
        { kind: "Stop", provider: "claude", sessionId: "unviewed", observedAt: "2026-08-01T00:00:01.000Z" },
      ]);
    } finally {
      db.close();
    }
    // A month later: stale by any TTL, but the result was never viewed.
    const harness = makeHarness({ now: () => "2026-09-01T00:00:00.000Z" });
    expect(await runCli(["sessions", "prune", "0.5"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("pruned 0 sessions\n");
    expect(listRows().map((row) => row.sessionId)).toEqual(["unviewed"]);
  });

  test("sessions prune keeps a row holding a live view clock until the sweep has dismissed it", async () => {
    // The result is long past any lease but was viewed recently: the 24h
    // post-view expiry owns its removal, and the operator prune must not
    // shortcut it.
    initRegistry();
    const viewedAt = "2026-08-31T00:00:00.000Z";
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "viewed",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: "2026-08-01T00:00:00.000Z",
        },
        { kind: "Stop", provider: "claude", sessionId: "viewed", observedAt: "2026-08-01T00:00:01.000Z" },
      ]);
      expect(viewSession(db, "claude", "viewed", viewedAt)).toBe("applied");
    } finally {
      db.close();
    }
    // 23:59 after the view, with a 12h TTL: stale by the lease, held by the clock.
    const inWindow = makeHarness({ now: () => "2026-08-31T23:59:00.000Z" });
    expect(await runCli(["sessions", "prune", "12"], inWindow.deps)).toBe(0);
    expect(inWindow.stdout()).toBe("pruned 0 sessions\n");
    expect(listRows().map((row) => row.sessionId)).toEqual(["viewed"]);

    // Past view + 24h the daemon's sweep dismisses the result (clearing the
    // clock); only then does the same operator prune remove the stale row.
    const sweep = openRegistryDatabase(paths.database, "readwrite");
    try {
      expect(sweepExpiredResults(sweep, "2026-09-01T00:01:00.000Z", "2026-09-01T00:01:00.000Z")).toBe(1);
    } finally {
      sweep.close();
    }
    const afterWindow = makeHarness({ now: () => "2026-09-01T00:01:00.000Z" });
    expect(await runCli(["sessions", "prune", "12"], afterWindow.deps)).toBe(0);
    expect(afterWindow.stdout()).toBe("pruned 1 session\n");
    expect(listRows()).toEqual([]);
  });

  test("sessions clear removes Paseo-linked descendants with the orchestrator", async () => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "orchestrator",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: NOW,
          origin: { kind: "paseo", ref: "agent-0" },
        },
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "worker",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: NOW,
          origin: { kind: "paseo", ref: "agent-1" },
        },
      ]);
      db.run(
        "UPDATE active_sessions SET origin_subagent = 1, origin_parent_ref = 'agent-0' WHERE session_id = 'worker'",
      );
    } finally {
      db.close();
    }
    const harness = makeHarness();
    expect(await runCli(["sessions", "clear", "claude", "orchestrator"], harness.deps)).toBe(0);
    expect(listRows()).toEqual([]);
  });

  test("sessions ack clears a session's unread state", async () => {
    initRegistry();
    const start = makeHarness({ stdin: stdinOf(startEvent("a1")) });
    expect(await runCli(["event", "claude"], start.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ status: "idle", unreadSince: null });

    // A turn finishing is the unread result the user has not viewed yet.
    const stop = makeHarness({ stdin: stdinOf(JSON.stringify({ hook_event_name: "Stop", session_id: "a1" })) });
    expect(await runCli(["event", "claude"], stop.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ status: "idle", unreadSince: NOW });

    const harness = makeHarness();
    expect(await runCli(["sessions", "ack", "claude", "a1"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.stderr()).toBe("");
    expect(listRows()[0]).toMatchObject({ status: "idle", unreadSince: null });

    // Acknowledging an already-read session is a no-op that still exits zero.
    expect(await runCli(["sessions", "ack", "claude", "a1"], harness.deps)).toBe(0);
    expect(listRows()[0]?.unreadSince).toBeNull();
  });

  test("sessions ack validates args", async () => {
    initRegistry();
    for (const args of [
      ["sessions", "ack", "bogus", "x"],
      ["sessions", "ack", "claude"],
      ["sessions", "ack", "claude", ""],
      ["sessions", "ack", "claude", "s1", "extra"],
    ]) {
      const harness = makeHarness();
      expect(await runCli(args, harness.deps)).toBe(1);
      expect(harness.stderr()).toContain("sessions ack <provider> <session-id>");
      expect(harness.stdout()).toBe("");
    }
  });

  test("sessions clear targets only the exact provider/session composite identity", async () => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "shared",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: NOW,
        },
        {
          kind: "SessionStart",
          provider: "kimi",
          sessionId: "shared",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: NOW,
        },
      ]);
    } finally {
      db.close();
    }

    const harness = makeHarness();
    expect(await runCli(["sessions", "clear", "claude", "shared"], harness.deps)).toBe(0);
    // The kimi row with the same session ID survives, slot uncompacted.
    expect(listRows().map((row) => [row.provider, row.sessionId, row.logicalSlot])).toEqual([["kimi", "shared", 2]]);
  });

  test("sessions clear and clear-all reject an unsupported schema without mutating rows", async () => {
    seed();
    const before = listRows();
    const raw = new Database(paths.database);
    try {
      raw.exec("PRAGMA user_version = 99");
    } finally {
      raw.close();
    }

    const clear = makeHarness();
    expect(await runCli(["sessions", "clear", "claude", "a"], clear.deps)).not.toBe(0);
    expect(clear.stdout()).toBe("");
    expect(clear.stderr()).not.toBe("");

    const clearAll = makeHarness();
    expect(await runCli(["sessions", "clear-all"], clearAll.deps)).not.toBe(0);
    expect(clearAll.stdout()).toBe("");
    expect(clearAll.stderr()).not.toBe("");

    const restore = new Database(paths.database);
    try {
      restore.exec("PRAGMA user_version = 18");
    } finally {
      restore.close();
    }
    expect(listRows()).toEqual(before);
  });

  test("sessions commands reject malformed usage with nonzero and stderr", async () => {
    initRegistry();
    for (const args of [
      ["sessions"],
      ["sessions", "bogus"],
      ["sessions", "list", "extra"],
      ["sessions", "clear", "claude"],
      ["sessions", "clear", "bogus", "s1"],
      ["sessions", "clear", "claude", "s1", "extra"],
      ["sessions", "ack", "bogus", "s1"],
      ["sessions", "ack", "claude", "s1", "extra"],
      ["sessions", "view"],
      ["sessions", "view", "bogus", "s1"],
      ["sessions", "view", "claude", "s1", "2026-08-06T00:00:00.000Z", "extra"],
      ["sessions", "clear-all", "extra"],
    ]) {
      const harness = makeHarness();
      expect(await runCli(args, harness.deps)).not.toBe(0);
      expect(harness.stderr()).not.toBe("");
      expect(harness.stdout()).toBe("");
    }
  });

  test("sessions view clears the badge, keeps the card, and stamps viewed_since", async () => {
    initRegistry();
    const startHarness = makeHarness({ stdin: stdinOf(startEvent("v1")) });
    expect(await runCli(["event", "claude"], startHarness.deps)).toBe(0);
    const stop = makeHarness({ stdin: stdinOf(JSON.stringify({ hook_event_name: "Stop", session_id: "v1" })) });
    expect(await runCli(["event", "claude"], stop.deps)).toBe(0);

    const harness = makeHarness();
    expect(await runCli(["sessions", "view", "claude", "v1"], harness.deps)).toBe(0);
    expect(harness.stdout()).toBe("");
    expect(harness.stderr()).toBe("");
    // The card stays: done_since holds it; the badge is gone; the clock runs.
    expect(listRows()[0]).toMatchObject({ status: "idle", unreadSince: null });

    const db = openRegistryDatabase(paths.database, "readonly");
    try {
      const row = db.query("SELECT done_since, viewed_since FROM active_sessions WHERE session_id = 'v1'").get() as {
        done_since: string | null;
        viewed_since: string | null;
      };
      expect(row.done_since).toBe(NOW);
      expect(row.viewed_since).toBe(NOW);
    } finally {
      db.close();
    }
  });

  test("sessions view validates args", async () => {
    initRegistry();
    for (const args of [
      ["sessions", "view", "bogus", "x"],
      ["sessions", "view", "claude"],
      ["sessions", "view", "claude", ""],
      ["sessions", "view", "claude", "s1", "2026-08-06T00:00:00.000Z", "extra"],
    ]) {
      const harness = makeHarness();
      expect(await runCli(args, harness.deps)).toBe(1);
      expect(harness.stderr()).toContain("usage: dealerboard <command>");
      expect(harness.stdout()).toBe("");
    }
  });

  test("sessions ack accepts an optional watermark and protects newer results", async () => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "w1",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: NOW,
        },
        { kind: "Stop", provider: "claude", sessionId: "w1", observedAt: LATER },
      ]);
    } finally {
      db.close();
    }
    // The watermark equals the stamp the gesture's snapshot showed (NOW-era);
    // the LATER result is newer and survives.
    const harness = makeHarness();
    expect(await runCli(["sessions", "ack", "claude", "w1", NOW], harness.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ unreadSince: LATER });

    // The "-" token is a causal-null watermark: it consumes nothing.
    expect(await runCli(["sessions", "ack", "claude", "w1", "-"], harness.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ unreadSince: LATER }); // still protected

    // No watermark (the deck/bare-CLI shape) dismisses unconditionally.
    expect(await runCli(["sessions", "ack", "claude", "w1"], harness.deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ unreadSince: null });
  });

  test("sessions view honors the same watermark discipline", async () => {
    initRegistry();
    const db = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(db, [
        {
          kind: "SessionStart",
          provider: "claude",
          sessionId: "v2",
          title: null,
          project: null,
          ghosttyTerminalId: null,
          transcriptPath: null,
          model: null,
          observedAt: NOW,
        },
        { kind: "Stop", provider: "claude", sessionId: "v2", observedAt: LATER },
      ]);
    } finally {
      db.close();
    }
    // A causal-null view protects the result it never saw.
    expect(await runCli(["sessions", "view", "claude", "v2", "-"], makeHarness().deps)).toBe(0);
    expect(listRows()[0]).toMatchObject({ unreadSince: LATER });
    const viewedRow = openRegistryDatabase(paths.database, "readonly");
    try {
      expect(viewedRow.query("SELECT viewed_since FROM active_sessions WHERE session_id = 'v2'").get()).toEqual({
        viewed_since: null,
      });
    } finally {
      viewedRow.close();
    }
  });

  test("a watermark must be a canonical instant or the '-' token", async () => {
    initRegistry();
    for (const args of [
      ["sessions", "ack", "claude", "s1", "extra"], // the pre-existing pin: still rejected, now as a non-canonical watermark
      ["sessions", "ack", "claude", "s1", "2026-08-06"], // date only — not canonical
      ["sessions", "ack", "claude", "s1", "not-a-time"],
      ["sessions", "view", "claude", "s1", "extra"],
    ]) {
      const harness = makeHarness();
      expect(await runCli(args, harness.deps)).toBe(1);
      expect(harness.stdout()).toBe("");
      expect(harness.stderr()).not.toBe("");
    }
  });
});

describe("usage and routing", () => {
  test("no arguments and unknown commands are usage errors", async () => {
    for (const args of [[], ["bogus"], ["init", "extra"]]) {
      const harness = makeHarness();
      expect(await runCli(args, harness.deps)).not.toBe(0);
      expect(harness.stderr()).not.toBe("");
      expect(harness.stdout()).toBe("");
    }
  });
});

describe("daemon command", () => {
  test("routes to the projection daemon with the resolved paths and diagnostics sink", async () => {
    const harness = makeHarness();
    let seenPaths: AppPaths | undefined;
    let seenDiagnostics: unknown;
    harness.deps.runDaemon = (daemonPaths, diagnostics) => {
      seenPaths = daemonPaths;
      seenDiagnostics = diagnostics;
      return 0;
    };
    expect(await runCli(["daemon"], harness.deps)).toBe(0);
    expect(seenPaths).toBe(paths);
    expect(seenDiagnostics).toBe(harness.deps.diagnostics);
    expect(harness.stdout()).toBe("");
    expect(harness.stderr()).toBe("");
  });

  test("rejects extra arguments with usage and never starts the daemon", async () => {
    const harness = makeHarness();
    let started = false;
    harness.deps.runDaemon = () => {
      started = true;
      return 0;
    };
    expect(await runCli(["daemon", "extra"], harness.deps)).not.toBe(0);
    expect(started).toBe(false);
    expect(harness.stdout()).toBe("");
    expect(harness.stderr()).not.toBe("");
  });
});

const collectorStub = (overrides: Partial<QuotaCollector> = {}): QuotaCollector => ({
  start: () => {},
  stop: () => {},
  pollNow: () => Promise.resolve(),
  ...overrides,
});

const tokenCollectorStub = (overrides: Partial<TokenUsageCollector> = {}): TokenUsageCollector => ({
  start: () => {},
  stop: () => {},
  pollNow: () => Promise.resolve(),
  ...overrides,
});

const evenerCollectorStub = (overrides: Partial<EvenerCollector> = {}): EvenerCollector => ({
  start: () => {},
  stop: () => {},
  ...overrides,
});

describe("daemon Evener collector boundary", () => {
  const stillRunning = (ms: number): Promise<string> =>
    new Promise((resolve) => setTimeout(() => resolve("still running"), ms));

  test("starts after publication and applies AppWire updates through the registry", async () => {
    initRegistry();
    const boundaryObservedAt = new Date().toISOString();
    const seedDb = openRegistryDatabase(paths.database, "readwrite");
    try {
      applyRegistryEvents(seedDb, [
        {
          kind: "SessionObserved",
          provider: "evener",
          sessionId: "root",
          title: "Evener root",
          project: "project",
          transcriptPath: null,
          model: "evener-model",
          observedAt: boundaryObservedAt,
        },
        {
          kind: "SubagentStart",
          provider: "evener",
          sessionId: "stale",
          parentSessionId: "root",
          title: "Stale child",
          project: "project",
          model: "evener-model",
          observedAt: boundaryObservedAt,
        },
        {
          kind: "SessionObserved",
          provider: "codex",
          sessionId: "codex-root",
          title: "Codex root",
          project: "project",
          transcriptPath: null,
          model: "codex-model",
          observedAt: boundaryObservedAt,
        },
        {
          kind: "SubagentStart",
          provider: "codex",
          sessionId: "codex-child",
          parentSessionId: "codex-root",
          title: "Codex child",
          project: "project",
          model: "codex-model",
          observedAt: boundaryObservedAt,
        },
      ]);
    } finally {
      seedDb.close();
    }
    let snapshotExistedAtStart = false;
    let resolvedConnection = false;
    let afterIncremental: ReturnType<typeof listSessions> = [];
    let afterAuthoritative: ReturnType<typeof listSessions> = [];
    const harness = makeHarness({
      createEvenerCollector: (options) =>
        evenerCollectorStub({
          start: () => {
            snapshotExistedAtStart = existsSync(paths.snapshot);
            resolvedConnection = options.connection()?.url === "ws://127.0.0.1:9180/rpc";
            options.onUpdate({
              events: [
                {
                  kind: "SessionObserved",
                  provider: "evener",
                  sessionId: "evener-1",
                  title: "Evener session",
                  project: "project",
                  transcriptPath: null,
                  model: "gpt-5.6-sol",
                  observedAt: NOW,
                },
              ],
              activeChildSessionIds: null,
              archivedRootSessionIds: null,
            });
            afterIncremental = listRows();
            options.onUpdate({ events: [], activeChildSessionIds: [], archivedRootSessionIds: [] });
            afterAuthoritative = listRows();
          },
        }),
      resolveEvenerHubConnection: () => ({ url: "ws://127.0.0.1:9180/rpc", token: "test-only" }),
      createQuotaCollector: () => collectorStub(),
      createTokenUsageCollector: () => tokenCollectorStub(),
    });

    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(snapshotExistedAtStart).toBe(true);
    expect(resolvedConnection).toBe(true);
    expect(listRows()).toContainEqual(
      expect.objectContaining({ provider: "evener", sessionId: "evener-1", model: "gpt-5.6-sol" }),
    );
    expect(afterIncremental).toContainEqual(expect.objectContaining({ provider: "evener", sessionId: "stale" }));
    expect(afterAuthoritative).not.toContainEqual(expect.objectContaining({ provider: "evener", sessionId: "stale" }));
    expect(afterAuthoritative).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "evener", sessionId: "root" }),
        expect.objectContaining({ provider: "codex", sessionId: "codex-root" }),
        expect.objectContaining({ provider: "codex", sessionId: "codex-child" }),
      ]),
    );
  });

  test("contains an Evener registry callback failure and still starts the daemon", async () => {
    initRegistry();
    const harness = makeHarness({
      applyEvenerUpdate: () => {
        throw new Error("registry callback exploded");
      },
      createEvenerCollector: (options) =>
        evenerCollectorStub({
          start: () => options.onUpdate({ events: [], activeChildSessionIds: null, archivedRootSessionIds: null }),
        }),
      createQuotaCollector: () => collectorStub(),
      createTokenUsageCollector: () => tokenCollectorStub(),
    });

    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(harness.diagnostics).toEqual([
      expect.objectContaining({ component: "evener", code: "evener_collector_failed", provider: "evener" }),
    ]);
  });
});

describe("daemon quota collector boundary", () => {
  // The default runDaemon closure starts a real ProjectionDaemon against the
  // temp registry, so its promise never resolves; the race proves the closure
  // neither throws nor rejects. Bun exits with the daemon's interval armed.
  const stillRunning = (ms: number): Promise<string> =>
    new Promise((resolve) => setTimeout(() => resolve("still running"), ms));

  test("starts the quota collector only after the daemon has published", async () => {
    initRegistry();
    let starts = 0;
    let snapshotExistedAtStart = false;
    const harness = makeHarness({
      createQuotaCollector: () =>
        collectorStub({
          start: () => {
            starts += 1;
            snapshotExistedAtStart = existsSync(paths.snapshot);
          },
        }),
      createTokenUsageCollector: () => tokenCollectorStub(),
    });
    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(starts).toBe(1);
    expect(snapshotExistedAtStart).toBe(true);
    expect(harness.diagnostics).toEqual([]);
  });

  test("contains a collector construction failure and still starts the daemon", async () => {
    initRegistry();
    const harness = makeHarness({
      createQuotaCollector: () => {
        throw new Error("collector factory exploded");
      },
      createTokenUsageCollector: () => tokenCollectorStub(),
    });
    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(harness.diagnostics.length).toBe(1);
    const record = harness.diagnostics[0];
    if (record === undefined) {
      throw new Error("expected one boundary diagnostic");
    }
    expect(record).toMatchObject({ component: "cli", code: "quota_collector_failed" });
    expect(record.provider).toBeUndefined();
    expect(Object.keys(record).every((key) => DIAGNOSTIC_KEYS.has(key))).toBe(true);
  });

  test("contains a collector start failure and still starts the daemon", async () => {
    initRegistry();
    const harness = makeHarness({
      createQuotaCollector: () =>
        collectorStub({
          start: () => {
            throw new Error("collector start exploded");
          },
        }),
      createTokenUsageCollector: () => tokenCollectorStub(),
    });
    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(harness.diagnostics.length).toBe(1);
    const record = harness.diagnostics[0];
    if (record === undefined) {
      throw new Error("expected one boundary diagnostic");
    }
    expect(record).toMatchObject({ component: "cli", code: "quota_collector_failed" });
    expect(record.provider).toBeUndefined();
    expect(Object.keys(record).every((key) => DIAGNOSTIC_KEYS.has(key))).toBe(true);
  });
});

describe("daemon token-usage collector boundary", () => {
  // The default runDaemon closure starts a real ProjectionDaemon against the
  // temp registry, so its promise never resolves; the race proves the closure
  // neither throws nor rejects. Bun exits with the daemon's interval armed.
  const stillRunning = (ms: number): Promise<string> =>
    new Promise((resolve) => setTimeout(() => resolve("still running"), ms));

  test("starts the token-usage collector only after the daemon has published", async () => {
    initRegistry();
    let starts = 0;
    let snapshotExistedAtStart = false;
    const order: string[] = [];
    const harness = makeHarness({
      createQuotaCollector: () =>
        collectorStub({
          start: () => {
            order.push("quota");
          },
        }),
      createTokenUsageCollector: () =>
        tokenCollectorStub({
          start: () => {
            starts += 1;
            order.push("token");
            snapshotExistedAtStart = existsSync(paths.snapshot);
          },
        }),
    });
    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(starts).toBe(1);
    expect(snapshotExistedAtStart).toBe(true);
    expect(order).toEqual(["quota", "token"]);
    expect(harness.diagnostics).toEqual([]);
  });

  test("contains a collector construction failure and still starts the daemon", async () => {
    initRegistry();
    const harness = makeHarness({
      createQuotaCollector: () => collectorStub(),
      createTokenUsageCollector: () => {
        throw new Error("collector factory exploded");
      },
    });
    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(harness.diagnostics.length).toBe(1);
    const record = harness.diagnostics[0];
    if (record === undefined) {
      throw new Error("expected one boundary diagnostic");
    }
    expect(record).toMatchObject({ component: "token-usage", code: "token_usage_collector_failed" });
    expect(record.provider).toBeUndefined();
    expect(Object.keys(record).every((key) => DIAGNOSTIC_KEYS.has(key))).toBe(true);
  });

  test("contains a collector start failure and still starts the daemon", async () => {
    initRegistry();
    const harness = makeHarness({
      createQuotaCollector: () => collectorStub(),
      createTokenUsageCollector: () =>
        tokenCollectorStub({
          start: () => {
            throw new Error("collector start exploded");
          },
        }),
    });
    const outcome = runCli(["daemon"], harness.deps);
    expect(await Promise.race([outcome, stillRunning(25)])).toBe("still running");
    expect(existsSync(paths.snapshot)).toBe(true);
    expect(harness.diagnostics.length).toBe(1);
    const record = harness.diagnostics[0];
    if (record === undefined) {
      throw new Error("expected one boundary diagnostic");
    }
    expect(record).toMatchObject({ component: "token-usage", code: "token_usage_collector_failed" });
    expect(record.provider).toBeUndefined();
    expect(Object.keys(record).every((key) => DIAGNOSTIC_KEYS.has(key))).toBe(true);
  });
});

describe("two-process event smoke", () => {
  test("two simultaneous Bun processes allocate distinct positive logical slots", async () => {
    initRegistry();
    const helper = join(import.meta.dir, "helpers", "event-process.ts");
    const spawn = (sessionId: string) =>
      Bun.spawn([process.execPath, helper, paths.database, sessionId], {
        stdout: "pipe",
        stderr: "pipe",
      });
    const first = spawn("process-a");
    const second = spawn("process-b");
    const [exitA, exitB, errA, errB] = await Promise.all([
      first.exited,
      second.exited,
      new Response(first.stderr).text(),
      new Response(second.stderr).text(),
    ]);
    expect(exitA).toBe(0);
    expect(exitB).toBe(0);
    expect(errA).toBe("");
    expect(errB).toBe("");

    const rows = listRows();
    expect(rows.map((row) => row.sessionId).sort()).toEqual(["process-a", "process-b"]);
    const slots = rows.map((row) => row.logicalSlot);
    for (const slot of slots) {
      expect(typeof slot).toBe("number");
      expect(slot).toBeGreaterThan(0);
    }
    expect(new Set(slots).size).toBe(2);
  });
});
