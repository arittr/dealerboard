import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_WORKER_FALLBACK_TITLE,
  agyParentFromWorkerSessionId,
  agyWorkerSessionId,
  isAgyWorkerModel,
} from "../src/core/agy-workers";
import { ProjectionDaemon } from "../src/core/daemon";
import { resolveAppPaths } from "../src/core/paths";
import { readProjection } from "../src/core/projection";
import { decodeNativeHook } from "../src/core/providers";
import { applyRegistryEvents, listTitleTargets, syncPaseoStates } from "../src/core/registry";
import { initializeDatabase, openRegistryDatabase } from "../src/core/schema";
import { createSessionFactsResolver } from "../src/core/titles";

const at = (second: number): string => new Date(Date.UTC(2026, 10, 20, 8, 0, second)).toISOString();

const plannerLine = (
  stepIndex: number,
  second: number,
  model: string,
  toolCalls: ReadonlyArray<{ name: string; args?: Record<string, unknown> }> = [],
): string =>
  `${JSON.stringify({
    step_index: stepIndex,
    created_at: at(second),
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    model,
    tool_calls: toolCalls.map((call, idx) => ({
      id: `tc-${stepIndex}-${idx}`,
      name: call.name,
      args: call.args ?? {},
    })),
  })}\n`;

const genericLine = (stepIndex: number, second: number, content = "ok"): string =>
  `${JSON.stringify({
    step_index: stepIndex,
    created_at: at(second),
    source: "MODEL",
    type: "GENERIC",
    content,
  })}\n`;

describe("Antigravity orchestrator worker parity", () => {
  let home: string;
  let db: Database;
  let summariesDb: Database;
  let summariesDbPath: string;
  let transcriptPath: string;
  let resolver: ReturnType<typeof createSessionFactsResolver>;

  const rootId = "1d5ad1be-912c-4f26-8409-14ee13245fe8";
  const workerId = `${rootId}:worker`;

  const agyHook = (hookEventName: string, second: number, extra: Record<string, unknown> = {}): void => {
    applyRegistryEvents(
      db,
      decodeNativeHook(
        "agy",
        {
          hookEventName,
          conversationId: rootId,
          transcriptPath,
          cwd: "/Users/test/prime-rad/testbench",
          modelName: "gemini-pro-orchestrator",
          ...extra,
        },
        at(second),
      ),
    );
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "dealerboard-agy-workers-"));
    const paths = resolveAppPaths(home);
    initializeDatabase(paths);
    db = openRegistryDatabase(paths.database, "readwrite");

    const cliDir = join(home, ".gemini", "antigravity-cli");
    const logsDir = join(cliDir, "brain", rootId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    summariesDbPath = join(cliDir, "conversation_summaries.db");
    transcriptPath = join(logsDir, "transcript_full.jsonl");

    summariesDb = new Database(summariesDbPath);
    summariesDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_RUNNING',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        not_fully_idle INTEGER NOT NULL DEFAULT 1,
        killed INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '2026-11-20 08:00:01+00:00'
      );
    `);
    summariesDb.run(
      `INSERT INTO conversation_summaries
         (conversation_id, title, status, not_fully_idle, last_modified_time)
       VALUES (?, ?, 'CASCADE_RUN_STATUS_RUNNING', 1, ?)`,
      [rootId, "testbench impl", at(1)],
    );

    writeFileSync(
      transcriptPath,
      plannerLine(1, 1, "gemini-pro-orchestrator", [
        {
          name: "exit_plan_mode",
          args: {
            plan: "# Continuation Plan (Finish Task 4 + Tasks 5–7 on `feat/slice-1`)\n\nSECRET_PLAN_BODY_DO_NOT_RETAIN",
          },
        },
      ]) +
        plannerLine(2, 2, "gemini-flash-worker-agy", [
          {
            name: "run_command",
            args: { CommandLine: "uv run pytest -q", toolSummary: "Run testbench offline suite" },
          },
        ]),
    );

    resolver = createSessionFactsResolver({
      codexDatabasePath: join(home, "missing-codex.sqlite"),
      codexIndexPath: join(home, "missing-codex.jsonl"),
      kimiIndexPath: join(home, "missing-kimi.jsonl"),
      zcodeDatabasePath: join(home, "missing-zcode.sqlite"),
      agyDatabasePath: summariesDbPath,
      grokSessionsRoot: join(home, "missing-grok"),
    });

    agyHook("SessionStart", 0);
  });

  afterEach(() => {
    db.close();
    summariesDb.close();
    rmSync(home, { recursive: true, force: true });
  });

  const workerRow = () =>
    db
      .query(
        "SELECT parent_session_id, title, model, status, status_since, updated_at, activity_line, transcript_path FROM active_sessions WHERE provider = 'agy' AND session_id = ?",
      )
      .get(workerId) as {
      parent_session_id: string | null;
      title: string | null;
      model: string | null;
      status: string;
      status_since: string | null;
      updated_at: string;
      activity_line: string | null;
      transcript_path: string | null;
    } | null;

  const rootRow = () =>
    db
      .query(
        "SELECT title, model, status, activity_line FROM active_sessions WHERE provider = 'agy' AND session_id = ?",
      )
      .get(rootId) as {
      title: string | null;
      model: string | null;
      status: string;
      activity_line: string | null;
    } | null;

  const runPass = async (nowSecond = 10): Promise<void> => {
    let tick: () => void = () => {};
    let ready: () => void = () => {};
    const loaded = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const daemon = new ProjectionDaemon(resolveAppPaths(home), {
      now: () => at(nowSecond),
      nowMs: () => Date.parse(at(nowSecond)),
      schedule: (poll) => {
        tick = poll;
        return () => {};
      },
      resolveFacts: async (targets) => {
        const facts = await resolver.resolve(targets);
        ready();
        return facts;
      },
    });
    daemon.start();
    try {
      await loaded;
      await new Promise<void>((resolve) => setImmediate(resolve));
      tick();
    } finally {
      daemon.stop();
    }
  };

  test("identifies worker models and bounded worker session ids", () => {
    expect(isAgyWorkerModel("gemini-flash-worker-agy")).toBe(true);
    expect(isAgyWorkerModel("gemini-pro-orchestrator")).toBe(false);
    expect(isAgyWorkerModel("gemini-4-carbon-high")).toBe(false);
    expect(isAgyWorkerModel(null)).toBe(false);

    expect(agyWorkerSessionId(rootId)).toBe(workerId);
    expect(agyParentFromWorkerSessionId(workerId)).toBe(rootId);
    expect(agyParentFromWorkerSessionId(rootId)).toBeNull();
    expect(agyWorkerSessionId("x".repeat(250))).toBeNull();
  });

  test("hook path projects flash-worker-agy as a native child without overwriting parent pro-orchestrator model", () => {
    agyHook("PreInvocation", 1, { modelName: "gemini-pro-orchestrator" });
    agyHook("PreInvocation", 2, { modelName: "gemini-flash-worker-agy" });
    agyHook("PreToolUse", 3, {
      modelName: "gemini-flash-worker-agy",
      toolCall: { name: "run_command" },
    });

    expect(rootRow()).toMatchObject({
      model: "gemini-pro-orchestrator",
      status: "working",
    });
    expect(workerRow()).toMatchObject({
      parent_session_id: rootId,
      model: "gemini-flash-worker-agy",
      status: "working",
    });

    const projected = readProjection(db).agents;
    expect(projected).toHaveLength(2);
    expect(projected?.[0]).toMatchObject({
      sessionId: rootId,
      role: "primary",
      model: "gemini-pro-orchestrator",
      status: "working",
    });
    expect(projected?.[1]).toMatchObject({
      sessionId: workerId,
      role: "subagent",
      lineage: "native",
      parent: { provider: "agy", sessionId: rootId },
      model: "gemini-flash-worker-agy",
      status: "working",
    });

    // Completing enter_plan_mode or returning to pro-orchestrator removes the worker child immediately.
    agyHook("PostToolUse", 4, {
      modelName: "gemini-flash-worker-agy",
      toolCall: { name: "enter_plan_mode" },
    });
    expect(workerRow()).toBeNull();
    expect(rootRow()?.model).toBe("gemini-pro-orchestrator");
  });

  test("discovers an in-flight worker from transcript, extracts sanitized plan heading, repairs polluted parent model, and separates Plan vs Command activity", async () => {
    // Simulate a legacy row whose parent model was previously overwritten by flash-worker-agy.
    db.run("UPDATE active_sessions SET model = 'gemini-flash-worker-agy', status = 'working' WHERE session_id = ?", [
      rootId,
    ]);

    const firstFacts = await resolver.resolve(listTitleTargets(db));
    expect(JSON.stringify(firstFacts)).not.toContain("SECRET_PLAN_BODY_DO_NOT_RETAIN");

    await runPass(10);
    // Second pass resolves worker activityLine now that workerId is a registered TitleTarget.
    await runPass(12);

    expect(rootRow()).toEqual({
      title: "testbench impl",
      model: "gemini-pro-orchestrator",
      status: "working",
      activity_line: "Plan",
    });
    expect(workerRow()).toEqual({
      parent_session_id: rootId,
      title: "Continuation Plan (Finish Task 4 + Tasks 5–7 on feat/slice-1)",
      model: "gemini-flash-worker-agy",
      status: "working",
      status_since: at(2),
      updated_at: at(2),
      activity_line: "Run testbench offline suite",
      transcript_path: transcriptPath,
    });
  });

  test("handles compact transcript JSON-quoted plan args and falls back when heading is absent", async () => {
    writeFileSync(
      transcriptPath,
      plannerLine(1, 1, "gemini-pro-orchestrator", [
        {
          name: "exit_plan_mode",
          args: {
            plan: '"# Execution Plan: Slice 1 — Multi-Harness Runner\\n\\nBody text"',
          },
        },
      ]) + plannerLine(2, 2, "gemini-flash-worker-agy", [{ name: "edit_file", args: { Path: "/a.py" } }]),
    );
    await runPass(10);
    await runPass(11);
    expect(workerRow()?.title).toBe("Execution Plan: Slice 1 — Multi-Harness Runner");
    expect(workerRow()?.activity_line).toBe("edit_file a.py");

    // Next handoff without a markdown heading falls back to AGY_WORKER_FALLBACK_TITLE.
    appendFileSync(
      transcriptPath,
      plannerLine(3, 3, "gemini-flash-worker-agy", [{ name: "enter_plan_mode", args: { reason: "done" } }]) +
        plannerLine(4, 4, "gemini-pro-orchestrator", [{ name: "exit_plan_mode", args: { plan: '""' } }]) +
        plannerLine(5, 5, "gemini-flash-worker-agy", [{ name: "run_command", args: { CommandLine: "pytest" } }]),
    );
    await runPass(12);
    expect(workerRow()).toMatchObject({
      title: AGY_WORKER_FALLBACK_TITLE,
      status_since: at(5),
      updated_at: at(5),
    });
  });

  test("removes worker child after recorded enter_plan_mode or orchestrator turn even without a stop hook", async () => {
    await runPass(10);
    expect(workerRow()).not.toBeNull();

    appendFileSync(
      transcriptPath,
      plannerLine(3, 4, "gemini-flash-worker-agy", [
        { name: "enter_plan_mode", args: { reason: "Plan review cadence checkpoint" } },
      ]),
    );
    await runPass(12);
    expect(workerRow()).toBeNull();

    // Resumes cleanly on the next handoff with fresh status_since.
    appendFileSync(
      transcriptPath,
      plannerLine(4, 6, "gemini-pro-orchestrator", [
        { name: "exit_plan_mode", args: { plan: "# Slice 1 Task 6 Plan\n\nDetails" } },
      ]) + plannerLine(5, 7, "gemini-flash-worker-agy", [{ name: "edit_file", args: { Path: "/b.py" } }]),
    );
    await runPass(14);
    expect(workerRow()).toMatchObject({
      title: "Slice 1 Task 6 Plan",
      status: "working",
      status_since: at(7),
      updated_at: at(7),
    });
  });

  test("removes worker child when conversation_summaries settles newer than last worker turn", async () => {
    agyHook("PreInvocation", 2, { modelName: "gemini-flash-worker-agy" });
    await runPass(10);
    expect(workerRow()).not.toBeNull();

    summariesDb.run(
      `UPDATE conversation_summaries
          SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0, last_modified_time = ?
        WHERE conversation_id = ?`,
      [at(6), rootId],
    );
    await runPass(12);
    expect(workerRow()).toBeNull();
    expect(rootRow()?.status).toBe("idle");
  });

  test("a hook arriving while a sweep runs prevents stale worker stop from clobbering a new worker turn", async () => {
    agyHook("PreInvocation", 2, { modelName: "gemini-flash-worker-agy" });
    appendFileSync(
      transcriptPath,
      plannerLine(3, 4, "gemini-flash-worker-agy", [{ name: "enter_plan_mode", args: { reason: "checkpoint" } }]),
    );

    let tick: () => void = () => {};
    let finish: (() => void) | undefined;
    let ready: (() => void) | undefined;
    const loaded = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const daemon = new ProjectionDaemon(resolveAppPaths(home), {
      now: () => at(10),
      nowMs: () => Date.parse(at(10)),
      schedule: (poll) => {
        tick = poll;
        return () => {};
      },
      resolveFacts: async (targets) => {
        const facts = await resolver.resolve(targets);
        ready?.();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return facts;
      },
    });
    daemon.start();
    try {
      await loaded;
      // Concurrent hook starts a fresh worker turn at t=5 while the sweep is in flight.
      agyHook("PreInvocation", 5, { modelName: "gemini-flash-worker-agy" });
      finish?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      tick();
      expect(workerRow()).not.toBeNull();
    } finally {
      daemon.stop();
    }
  });

  test("preserves worker on partial terminal line until newline arrives and progresses past >4 MiB tool output", async () => {
    await runPass(10);
    expect(workerRow()).not.toBeNull();

    const handback = plannerLine(3, 4, "gemini-flash-worker-agy", [
      { name: "enter_plan_mode", args: { reason: "checkpoint" } },
    ]);
    appendFileSync(transcriptPath, handback.slice(0, -1));
    await runPass(11);
    expect(workerRow()).not.toBeNull();

    appendFileSync(transcriptPath, "\n");
    await runPass(12);
    expect(workerRow()).toBeNull();

    // Start again followed by a 5 MiB GENERIC output line, then handback: takes 2 passes to reach EOF.
    appendFileSync(
      transcriptPath,
      plannerLine(4, 13, "gemini-pro-orchestrator", [{ name: "exit_plan_mode", args: { plan: "# Big Output Plan" } }]) +
        plannerLine(5, 14, "gemini-flash-worker-agy", [{ name: "run_command", args: { CommandLine: "pytest" } }]),
    );
    await runPass(15);
    expect(workerRow()).not.toBeNull();

    appendFileSync(
      transcriptPath,
      genericLine(6, 16, "x".repeat(5 * 1024 * 1024)) +
        plannerLine(7, 17, "gemini-flash-worker-agy", [{ name: "enter_plan_mode", args: { reason: "done" } }]),
    );
    await runPass(18);
    expect(workerRow()).not.toBeNull();
    await runPass(20);
    expect(workerRow()).toBeNull();
  });

  test("syncPaseoStates repairs a primary agy row whose stored model was overwritten by -worker-agy", () => {
    db.run("UPDATE active_sessions SET model = 'gemini-flash-worker-agy' WHERE session_id = ?", [rootId]);
    const changes = syncPaseoStates(db, [
      {
        provider: "agy",
        sessionId: rootId,
        agentId: "ef15ec5b-1b25-46a4-a9ef-08318871bb1c",
        requiresAttention: false,
        isSubagent: false,
        parentAgentId: null,
        attentionTimestamp: null,
        updatedAt: at(5),
        archivedAt: null,
        title: "testbench impl",
        lastStatus: "idle",
        model: "gemini-pro-orchestrator",
      },
    ]);
    expect(changes).toBeGreaterThan(0);
    expect(rootRow()?.model).toBe("gemini-pro-orchestrator");
  });
});
