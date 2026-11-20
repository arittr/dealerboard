/**
 * Compiled-binary entry point and command router.
 *
 * Grammar (exact):
 *   dealerboard init
 *   dealerboard event <claude|codex|kimi|pi|omp|zcode|deepseek|grok|qwen|evener>
 *   dealerboard daemon
 *   dealerboard sessions list
 *   dealerboard sessions activate evener <session-id>
 *   dealerboard sessions clear <provider> <session-id>
 *   dealerboard sessions ack <provider> <session-id> [watermark]
 *   dealerboard sessions view <provider> <session-id> [watermark]
 *   dealerboard sessions clear-all
 *   dealerboard sessions prune [max-age-hours]
 *
 * The event path is fail-open for provider hooks: it reads a bounded stdin
 * payload (see `MAX_STDIN_BYTES`), parses one JSON object, applies the decoded
 * events in one transaction with a single bounded retry for SQLite contention,
 * logs only fixed diagnostic codes, prints nothing, and always exits zero. The
 * daemon subcommand starts the long-lived projection and maintenance loop and
 * normally runs until the process is terminated. The other subcommands report
 * concise errors on stderr and return nonzero.
 */

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { PROVIDER_KEYS, type Provider, type RegistryEvent } from "../protocol";
import { enrichAgyHookPayload } from "./agy-summaries";
import { type DiscoverClaudeGhosttyTerminal, discoverClaudeGhosttyTerminal } from "./claude-ghostty-binding";
import { PASEO_BACKGROUND_SETTLE_GRACE_MS, ProjectionDaemon } from "./daemon";
import { createFileDiagnostics, type DiagnosticRecord } from "./diagnostics";
import {
  createEvenerCollector,
  evenerSessionUrl,
  resolveEvenerHubConnection,
  resolveEvenerHubEndpoints,
} from "./evener";
import { detectOrigin } from "./origin";
import { createPaseoAgentStateLoader, isKnownProviderState } from "./paseo";
import { type AppPaths, resolveAppPaths } from "./paths";
import { decodeNativeHook } from "./providers";
import { createQuotaCollector } from "./quota";
import {
  acknowledgeSession,
  applyEvenerCollectorUpdate,
  applyRegistryEvents,
  clearAllSessions,
  clearSession,
  type GestureWatermark,
  listSessions,
  type PaseoSyncState,
  pruneStaleSessions,
  syncPaseoStates,
  viewSession,
} from "./registry";
import { initializeDatabase, openRegistryDatabase, UnsupportedSchemaVersion } from "./schema";
import { createSessionFactsResolver } from "./titles";
import { createTokenUsageCollector, resolveAgentsviewBin } from "./token-usage";

export const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const RETRY_DELAY_MS = 25;
const DIAGNOSTIC_COMPONENT = "cli";

export type CliProcessExecutor = (file: string, args: readonly string[]) => Promise<void>;

const executeFile: CliProcessExecutor = async (file, args) => {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[0] !== "EVENER_HUB_AUTH_TOKEN" && entry[1] !== undefined,
    ),
  );
  const child = Bun.spawn([file, ...args], {
    env: environment,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error("child process failed");
  }
};

export type CliDependencies = {
  paths: AppPaths;
  stdin?: AsyncIterable<Uint8Array>;
  now?: () => string;
  delay?: (milliseconds: number) => Promise<void>;
  diagnostics?: (record: DiagnosticRecord) => void;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  openDatabase?: typeof openRegistryDatabase;
  applyEvents?: typeof applyRegistryEvents;
  applyEvenerUpdate?: typeof applyEvenerCollectorUpdate;
  discoverClaudeGhosttyTerminal?: DiscoverClaudeGhosttyTerminal;
  environment?: Readonly<Record<string, string | undefined>>;
  parentPid?: number;
  createQuotaCollector?: typeof createQuotaCollector;
  createTokenUsageCollector?: typeof createTokenUsageCollector;
  createEvenerCollector?: typeof createEvenerCollector;
  resolveEvenerHubConnection?: typeof resolveEvenerHubConnection;
  resolveEvenerHubEndpoints?: typeof resolveEvenerHubEndpoints;
  evenerSessionUrl?: typeof evenerSessionUrl;
  executeFile?: CliProcessExecutor;
  runDaemon?: (paths: AppPaths, diagnostics: (record: DiagnosticRecord) => void) => number | Promise<number>;
};

type ResolvedDependencies = Required<CliDependencies>;

const isProvider = (value: string | undefined): value is Provider =>
  value !== undefined && (PROVIDER_KEYS as readonly string[]).includes(value);

const boundString = (value: string): string => Array.from(value).slice(0, 256).join("");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorCode = (error: unknown): string | undefined => {
  if (isRecord(error) && typeof error["code"] === "string") {
    return error["code"];
  }
  return undefined;
};

/** Only SQLite busy/locked failures qualify for the single bounded retry. */
const isSqliteContention = (error: unknown): boolean => {
  const code = errorCode(error);
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code?.startsWith("SQLITE_BUSY_") === true ||
    code?.startsWith("SQLITE_LOCKED_") === true
  );
};

const isMissingDatabase = (error: unknown): boolean => errorCode(error) === "SQLITE_CANTOPEN";

/**
 * Consume stdin chunk by chunk, stopping as soon as the byte cap is crossed.
 * Returns null when the input exceeds the cap; trailing chunks are never
 * pulled.
 */
const readBoundedStdin = async (stdin: AsyncIterable<Uint8Array>, limit: number): Promise<Uint8Array | null> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    total += chunk.byteLength;
    if (total > limit) {
      return null;
    }
    chunks.push(chunk);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
};

const USAGE = `usage: dealerboard <command>

commands:
  init
  event <${PROVIDER_KEYS.join("|")}>
  daemon
  sessions list
  sessions activate evener <session-id>
  sessions clear <provider> <session-id>
  sessions ack <provider> <session-id> [watermark]
  sessions view <provider> <session-id> [watermark]
  sessions clear-all
  sessions prune [max-age-hours]
`;

const DEFAULT_PRUNE_MAX_AGE_HOURS = 24;

/** Parse the optional prune age: a positive number of hours, default 24. */
const parsePruneMaxAgeHours = (args: readonly string[]): number | undefined => {
  if (args.length === 0) {
    return DEFAULT_PRUNE_MAX_AGE_HOURS;
  }
  if (args.length === 1) {
    const parsed = Number(args[0]);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return undefined;
};

/** The causal-null watermark token: the gesture's snapshot showed no unread. */
const CAUSAL_NULL_WATERMARK = "-";

/**
 * Decode the optional watermark argument: absent = unconditional (null);
 * the `-` token = causal with a null stamp; a canonical UTC instant = causal
 * with that stamp. Anything else is a usage error (undefined).
 */
const parseGestureWatermark = (arg: string | undefined): GestureWatermark | null | undefined => {
  if (arg === undefined) {
    return null;
  }
  if (arg === CAUSAL_NULL_WATERMARK) {
    return { unreadSince: null };
  }
  const epoch = Date.parse(arg);
  if (Number.isNaN(epoch) || new Date(epoch).toISOString() !== arg) {
    return undefined;
  }
  return { unreadSince: arg };
};

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : "unknown error");

const isAgyAskQuestionPreToolUse = (payload: Record<string, unknown>): boolean => {
  const hookEventName = payload["hookEventName"] ?? payload["hook_event_name"];
  if (hookEventName !== "PreToolUse") {
    return false;
  }
  const toolCall = payload["toolCall"];
  const toolName = isRecord(toolCall) ? toolCall["name"] : (payload["tool_name"] ?? payload["toolName"]);
  return toolName === "ask_question";
};

const runEvent = async (args: readonly string[], deps: ResolvedDependencies): Promise<number> => {
  const providerArg = args[0];
  const emitAgyHookResult = providerArg === "agy";
  let agyHookStdout = "{}\n";
  const report = (record: Omit<DiagnosticRecord, "timestamp" | "component">): void => {
    try {
      deps.diagnostics({ timestamp: deps.now(), component: DIAGNOSTIC_COMPONENT, ...record });
    } catch {
      // A failing sink must never break the fail-open event path.
    }
  };

  try {
    try {
      if (!isProvider(providerArg)) {
        report({
          code: "unsupported_provider",
          ...(providerArg !== undefined ? { provider: boundString(providerArg) } : {}),
        });
        return 0;
      }
      if (args.length !== 1) {
        report({ code: "invalid_input", provider: providerArg });
        return 0;
      }

      const input = await readBoundedStdin(deps.stdin, MAX_STDIN_BYTES);
      if (input === null) {
        // Over the cap is distinct from malformed input: a provider that sends a
        // large tool payload (a file write or patch) must be able to bound the
        // failure without it looking like an unparseable event.
        report({ code: "payload_too_large", provider: providerArg });
        return 0;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(input));
      } catch {
        report({ code: "invalid_input", provider: providerArg });
        return 0;
      }
      if (!isRecord(payload)) {
        report({ code: "invalid_input", provider: providerArg });
        return 0;
      }
      if (emitAgyHookResult && isAgyAskQuestionPreToolUse(payload)) {
        agyHookStdout = '{"decision":"allow"}\n';
      }

      const decodedPayload =
        providerArg === "agy"
          ? enrichAgyHookPayload(payload, join(deps.paths.home, ".gemini/antigravity-cli/conversation_summaries.db"))
          : payload;
      const events = decodeNativeHook(providerArg, decodedPayload, deps.now());
      if (events.length === 0) {
        return 0;
      }
      // Origin evidence is spawn-time state of the hook helper's environment:
      // stamp it on every membership event before any per-provider rewrite.
      const origin = detectOrigin(deps.environment);
      let eventsToApply: RegistryEvent[] = events.map((event) =>
        event.kind === "SessionStart" || event.kind === "SessionObserved" ? { ...event, origin } : event,
      );
      // Every decoded event carries the same payload's session identity; the
      // first one is already bounded by the decoder.
      const sessionId = events[0]?.sessionId;

      let db: ReturnType<typeof openRegistryDatabase>;
      try {
        db = deps.openDatabase(deps.paths.database, "readwrite");
      } catch (error) {
        report({
          code:
            error instanceof UnsupportedSchemaVersion
              ? "unsupported_schema"
              : isMissingDatabase(error)
                ? "missing_database"
                : "internal_error",
          provider: providerArg,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
        return 0;
      }

      try {
        const start = eventsToApply[0];
        if (providerArg === "claude" && start?.kind === "SessionStart") {
          let terminalId: string | null = null;
          try {
            terminalId = await deps.discoverClaudeGhosttyTerminal({
              termProgram: deps.environment["TERM_PROGRAM"],
              tmux: deps.environment["TMUX"],
              parentPid: deps.parentPid,
            });
          } catch {
            terminalId = null;
          }
          if (terminalId === null) {
            report({ code: "claude_terminal_unbound", provider: providerArg, sessionId: start.sessionId });
          }
          // The spread preserves the origin stamped above.
          eventsToApply = [{ ...start, ghosttyTerminalId: terminalId }];
        }
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            deps.applyEvents(db, eventsToApply);
            return 0;
          } catch (error) {
            if (!isSqliteContention(error)) {
              report({
                code: "internal_error",
                provider: providerArg,
                ...(sessionId !== undefined ? { sessionId } : {}),
              });
              return 0;
            }
            if (attempt === 1) {
              report({
                code: "sqlite_busy",
                provider: providerArg,
                ...(sessionId !== undefined ? { sessionId } : {}),
              });
              return 0;
            }
            await deps.delay(RETRY_DELAY_MS);
          }
        }
      } finally {
        db.close();
      }
    } catch {
      report({
        code: "internal_error",
        ...(isProvider(providerArg) ? { provider: providerArg } : {}),
      });
    }
    return 0;
  } finally {
    // Antigravity (`agy`) parses hook stdout as HookResult JSON (`{}` for
    // SessionStart/PreInvocation/PostToolUse/Stop, `{"decision":"allow"}` for
    // PreToolUse on `ask_question`) and treats empty stdout as malformed JSON.
    if (emitAgyHookResult) {
      try {
        deps.stdout(agyHookStdout);
      } catch {
        // Broken pipe must never break the fail-open event path.
      }
    }
  }
};

const runInit = (args: readonly string[], deps: ResolvedDependencies): number => {
  if (args.length !== 0) {
    deps.stderr(USAGE);
    return 1;
  }
  try {
    initializeDatabase(deps.paths);
    return 0;
  } catch (error) {
    deps.stderr(`init failed: ${errorMessage(error)}\n`);
    return 1;
  }
};

const runSessions = async (args: readonly string[], deps: ResolvedDependencies): Promise<number> => {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case "activate": {
      const [providerArg, sessionId, ...extra] = rest;
      if (providerArg !== "evener" || sessionId === undefined || sessionId.length === 0 || extra.length > 0) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const endpoints = deps.resolveEvenerHubEndpoints({ home: deps.paths.home, environment: deps.environment });
        if (endpoints === null) {
          throw new Error("endpoint resolution failed");
        }
        const url = deps.evenerSessionUrl(endpoints, sessionId);
        if (url === null) {
          throw new Error("session identity resolution failed");
        }
        await deps.executeFile("/usr/bin/open", ["-u", url]);
        return 0;
      } catch {
        deps.stderr("sessions activate failed\n");
        return 1;
      }
    }
    case "list": {
      if (rest.length !== 0) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const db = deps.openDatabase(deps.paths.database, "readonly");
        try {
          deps.stdout(`${JSON.stringify(listSessions(db), null, 2)}\n`);
        } finally {
          db.close();
        }
        return 0;
      } catch (error) {
        deps.stderr(`sessions list failed: ${errorMessage(error)}\n`);
        return 1;
      }
    }
    case "clear": {
      const [providerArg, sessionId, ...extra] = rest;
      if (!isProvider(providerArg) || sessionId === undefined || sessionId.length === 0 || extra.length > 0) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const db = deps.openDatabase(deps.paths.database, "readwrite");
        try {
          clearSession(db, providerArg, sessionId);
        } finally {
          db.close();
        }
        return 0;
      } catch (error) {
        deps.stderr(`sessions clear failed: ${errorMessage(error)}\n`);
        return 1;
      }
    }
    case "ack": {
      const [providerArg, sessionId, watermarkArg, ...extra] = rest;
      const watermark = parseGestureWatermark(watermarkArg);
      if (
        !isProvider(providerArg) ||
        sessionId === undefined ||
        sessionId.length === 0 ||
        extra.length > 0 ||
        watermark === undefined
      ) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const db = deps.openDatabase(deps.paths.database, "readwrite");
        try {
          acknowledgeSession(db, providerArg, sessionId, deps.now(), watermark);
        } finally {
          db.close();
        }
        return 0;
      } catch (error) {
        deps.stderr(`sessions ack failed: ${errorMessage(error)}\n`);
        return 1;
      }
    }
    case "view": {
      const [providerArg, sessionId, watermarkArg, ...extra] = rest;
      const watermark = parseGestureWatermark(watermarkArg);
      if (
        !isProvider(providerArg) ||
        sessionId === undefined ||
        sessionId.length === 0 ||
        extra.length > 0 ||
        watermark === undefined
      ) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const db = deps.openDatabase(deps.paths.database, "readwrite");
        try {
          viewSession(db, providerArg, sessionId, deps.now(), watermark);
        } finally {
          db.close();
        }
        return 0;
      } catch (error) {
        deps.stderr(`sessions view failed: ${errorMessage(error)}\n`);
        return 1;
      }
    }
    case "clear-all": {
      if (rest.length !== 0) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const db = deps.openDatabase(deps.paths.database, "readwrite");
        try {
          clearAllSessions(db);
        } finally {
          db.close();
        }
        return 0;
      } catch (error) {
        deps.stderr(`sessions clear-all failed: ${errorMessage(error)}\n`);
        return 1;
      }
    }
    case "prune": {
      const maxAgeHours = parsePruneMaxAgeHours(rest);
      if (maxAgeHours === undefined) {
        deps.stderr(USAGE);
        return 1;
      }
      try {
        const cutoff = new Date(Date.parse(deps.now()) - maxAgeHours * 3_600_000).toISOString();
        const db = deps.openDatabase(deps.paths.database, "readwrite");
        try {
          const pruned = pruneStaleSessions(db, cutoff);
          deps.stdout(`pruned ${pruned} session${pruned === 1 ? "" : "s"}\n`);
        } finally {
          db.close();
        }
        return 0;
      } catch (error) {
        deps.stderr(`sessions prune failed: ${errorMessage(error)}\n`);
        return 1;
      }
    }
    default:
      deps.stderr(USAGE);
      return 1;
  }
};

const resolveDependencies = (dependencies: CliDependencies): ResolvedDependencies => ({
  stdin: (async function* () {
    // An absent stdin reads as empty input.
  })(),
  now: () => new Date().toISOString(),
  delay: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  diagnostics: () => {},
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  openDatabase: openRegistryDatabase,
  applyEvents: applyRegistryEvents,
  applyEvenerUpdate: applyEvenerCollectorUpdate,
  discoverClaudeGhosttyTerminal,
  environment: process.env,
  parentPid: process.ppid,
  createQuotaCollector,
  createTokenUsageCollector,
  createEvenerCollector,
  resolveEvenerHubConnection,
  resolveEvenerHubEndpoints,
  evenerSessionUrl,
  executeFile,
  runDaemon: (daemonPaths, diagnostics) => {
    const environment = process.env;
    const zcodeRoot = environment["ZCODE_HOME"] ?? join(daemonPaths.home, ".zcode");
    const grokRoot = environment["GROK_HOME"] ?? join(daemonPaths.home, ".grok");
    const resolveFacts = createSessionFactsResolver({
      codexIndexPath: join(daemonPaths.home, ".codex/session_index.jsonl"),
      codexDatabasePath: join(daemonPaths.home, ".codex/state_5.sqlite"),
      kimiIndexPath: join(daemonPaths.home, ".kimi-code/session_index.jsonl"),
      zcodeDatabasePath: join(zcodeRoot, "cli/db/db.sqlite"),
      agyDatabasePath: join(daemonPaths.home, ".gemini/antigravity-cli/conversation_summaries.db"),
      grokSessionsRoot: join(grokRoot, "sessions"),
    }).resolve;
    const loadPaseoAgentStates = createPaseoAgentStateLoader();
    const paseoDir = join(daemonPaths.home, ".paseo", "agents");
    // The sweep's halves split across the event-loop boundary: the filesystem
    // walk runs async (a slow disk must never stall the heartbeat the board's
    // liveness rides on), and the registry join is DB-only, applied by the
    // daemon on a later poll. The loader skips records naming unknown
    // providers, so the predicate narrows its string providers to the
    // canonical union on the way into the registry sync.
    const loadPaseo = async () => (await loadPaseoAgentStates(paseoDir)).filter(isKnownProviderState);
    const applyPaseo = (db: Database, states: readonly PaseoSyncState[]) =>
      syncPaseoStates(db, states, new Date(Date.now() - PASEO_BACKGROUND_SETTLE_GRACE_MS).toISOString());
    const daemon = new ProjectionDaemon(daemonPaths, { diagnostics, resolveFacts, loadPaseo, applyPaseo });
    daemon.start();
    const applyUpdate = dependencies.applyEvenerUpdate ?? applyEvenerCollectorUpdate;
    // Evener is observed through its supported daemon-wide AppWire feed. The
    // bearer capability stays in memory and is never logged or persisted.
    try {
      const createCollector = dependencies.createEvenerCollector ?? createEvenerCollector;
      const resolveConnection = dependencies.resolveEvenerHubConnection ?? resolveEvenerHubConnection;
      const evenerCollector = createCollector({
        connection: () => resolveConnection({ home: daemonPaths.home, environment }),
        diagnostics,
        onUpdate: (update) => {
          const db = openRegistryDatabase(daemonPaths.database, "readwrite");
          try {
            applyUpdate(db, update);
          } finally {
            db.close();
          }
        },
      });
      evenerCollector.start();
    } catch {
      try {
        diagnostics({
          timestamp: new Date().toISOString(),
          component: "evener",
          code: "evener_collector_failed",
          provider: "evener",
        });
      } catch {
        // A failing sink must never break daemon startup.
      }
    }
    // The collector is optional telemetry on its own scheduler: it comes up
    // only after the daemon is publishing, and any failure here is contained
    // to one fixed diagnostic so it can never prevent or unwind session
    // publication.
    try {
      const createCollector = dependencies.createQuotaCollector ?? createQuotaCollector;
      const quotaCollector = createCollector({
        quotaSnapshotPath: daemonPaths.quotaSnapshot,
        home: daemonPaths.home,
        environment,
        diagnostics,
      });
      quotaCollector.start();
    } catch {
      try {
        diagnostics({
          timestamp: new Date().toISOString(),
          component: DIAGNOSTIC_COMPONENT,
          code: "quota_collector_failed",
        });
      } catch {
        // A failing sink must never break daemon startup.
      }
    }
    // The token-usage collector is optional telemetry on its own scheduler,
    // contained exactly like the quota collector above.
    try {
      const createCollector = dependencies.createTokenUsageCollector ?? createTokenUsageCollector;
      const tokenUsageCollector = createCollector({
        agentsviewBin: resolveAgentsviewBin(environment),
        tokenUsageSnapshotPath: daemonPaths.tokenUsageSnapshot,
        diagnostics,
      });
      tokenUsageCollector.start();
    } catch {
      try {
        diagnostics({
          timestamp: new Date().toISOString(),
          component: "token-usage",
          code: "token_usage_collector_failed",
        });
      } catch {
        // A failing sink must never break daemon startup.
      }
    }
    return new Promise<number>(() => {
      // launchd owns the daemon lifetime; the poll timer keeps the process alive.
    });
  },
  ...dependencies,
});

export const runCli = async (args: readonly string[], dependencies: CliDependencies): Promise<number> => {
  const deps = resolveDependencies(dependencies);
  const [command, ...rest] = args;
  switch (command) {
    case "init":
      return runInit(rest, deps);
    case "event":
      return runEvent(rest, deps);
    case "daemon": {
      if (rest.length !== 0) {
        deps.stderr(USAGE);
        return 1;
      }
      return deps.runDaemon(deps.paths, deps.diagnostics);
    }
    case "sessions":
      return await runSessions(rest, deps);
    default:
      deps.stderr(USAGE);
      return 1;
  }
};

/** Incremental stdin chunks for the compiled binary entry point. */
const stdinChunks = async function* (): AsyncGenerator<Uint8Array> {
  const reader = Bun.stdin.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined && value.byteLength > 0) {
        yield value;
      }
    }
  } finally {
    reader.releaseLock();
  }
};

if (import.meta.main) {
  process.umask(0o077);
  const paths = resolveAppPaths();
  const exitCode = await runCli(process.argv.slice(2), {
    paths,
    stdin: stdinChunks(),
    diagnostics: createFileDiagnostics(paths.logsDirectory),
  });
  process.exit(exitCode);
}
