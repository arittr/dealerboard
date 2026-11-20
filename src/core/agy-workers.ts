/**
 * Resolve Antigravity (`agy`) Orchestrator execution-worker slices from transcripts.
 *
 * Antigravity's `gemini-pro-orchestrator*` models delegate implementation slices
 * via `exit_plan_mode` to `gemini-flash-worker-agy` inside the same conversation
 * before `enter_plan_mode` hands back for review. Mirroring `codex-subagents.ts`,
 * hooks surface worker activity immediately while incremental transcript reads
 * reconcile missed handbacks, extract sanitized plan headings, and rediscover
 * in-flight worker slices without retaining prompt or plan bodies.
 */

import { open } from "node:fs/promises";

export const AGY_WORKER_SESSION_SUFFIX = ":worker";
export const AGY_WORKER_FALLBACK_TITLE = "Flash worker";

const MAX_STRING_CODE_POINTS = 256;
const MAX_ACTIVITY_LINE_CODE_POINTS = 64;
const MAX_PLAN_HEADING_SLICE = 512;
const MAX_ARG_PREVIEW_SLICE = 512;
const READ_BUDGET = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

const AGY_FILE_KEYS = [
  "Path",
  "TargetFile",
  "AbsolutePath",
  "file_path",
  "path",
  "DirectoryPath",
  "SearchPath",
] as const;
const AGY_COMMAND_KEYS = ["CommandLine", "command", "cmd"] as const;
const AGY_SEARCH_KEYS = ["Query", "Pattern", "query", "pattern"] as const;
const AGY_URL_KEYS = ["Url", "url"] as const;

export type AgyOrchestratorWorker = {
  sessionId: string;
  parentSessionId: string;
  title: string | null;
  model: string | null;
  transcriptPath: string;
  turn: { startedAt: string; observedAt: string; status: "working" | "stopped" } | null;
};

export type AgyPrimaryWorkerFacts = {
  sessionId: string;
  parentModel: string | null;
  primaryActivity: string | null;
  workerActivity: string | null;
  worker: AgyOrchestratorWorker | null;
};

export type AgyWorkerTarget = {
  sessionId: string;
  transcriptPath: string | null;
};

type WorkerTurnState = {
  startedAt: string;
  observedAt: string;
  status: "working" | "stopped";
  title: string | null;
};

type TranscriptScanState = {
  inode: number;
  device: number;
  size: number;
  mtimeMs: number;
  offset: number;
  skippingLine: boolean;
  parentModel: string | null;
  workerModel: string | null;
  pendingPlanTitle: string | null;
  primaryActivity: string | null;
  workerActivity: string | null;
  turn: WorkerTurnState | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const bounded = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0
    ? Array.from(value.trim()).slice(0, MAX_STRING_CODE_POINTS).join("")
    : null;

const timestamp = (value: unknown): string | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

export const isAgyWorkerModel = (model: unknown): model is string =>
  typeof model === "string" && model.endsWith("-worker-agy");

export const isAgyOrchestratorModel = (model: unknown): model is string =>
  typeof model === "string" && model.includes("-orchestrator");

export const agyWorkerSessionId = (parentSessionId: string): string | null => {
  if (parentSessionId.length === 0 || parentSessionId.endsWith(AGY_WORKER_SESSION_SUFFIX)) {
    return null;
  }
  const candidate = `${parentSessionId}${AGY_WORKER_SESSION_SUFFIX}`;
  return Array.from(candidate).length <= MAX_STRING_CODE_POINTS ? candidate : null;
};

export const agyParentFromWorkerSessionId = (sessionId: string): string | null =>
  sessionId.endsWith(AGY_WORKER_SESSION_SUFFIX) && sessionId.length > AGY_WORKER_SESSION_SUFFIX.length
    ? sessionId.slice(0, -AGY_WORKER_SESSION_SUFFIX.length)
    : null;

const formatActivityPreview = (value: string): string | null => {
  const cleaned = value.replace(/\s+/gu, " ").trim();
  if (cleaned.length === 0) {
    return null;
  }
  const points = Array.from(cleaned);
  return points.length > MAX_ACTIVITY_LINE_CODE_POINTS
    ? `${points.slice(0, MAX_ACTIVITY_LINE_CODE_POINTS - 1).join("")}…`
    : cleaned;
};

const unquoteAgyArg = (value: unknown): string | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") {
    return null;
  }
  let text = value.slice(0, MAX_ARG_PREVIEW_SLICE).trim();
  if (text.length === 0 || text === "null" || text === '""') {
    return null;
  }
  if (text.startsWith('"')) {
    text = text.slice(1);
    if (text.endsWith('"')) {
      text = text.slice(0, -1);
    }
    text = text
      .replace(/\\r\\n|\\n|\\r/gu, "\n")
      .replace(/\\t/gu, " ")
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, "\\");
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const firstUnquotedArg = (args: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = unquoteAgyArg(args[key]);
    if (value !== null) {
      return value;
    }
  }
  return null;
};

const shortPathPreview = (rawPath: string): string | null => {
  const segments = rawPath
    .replace(/\\/gu, "/")
    .replace(/\/+$/u, "")
    .split("/")
    .filter((part) => part.length > 0);
  if (segments.length === 0) {
    return null;
  }
  if (segments.length === 1) {
    return segments[0] ?? null;
  }
  return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
};

const cleanUrlPreview = (rawUrl: string): string | null => {
  const withoutQuery = (rawUrl.split(/[?#]/u)[0] ?? "")
    .replace(/^https?:\/\//iu, "")
    .replace(/\/+$/u, "")
    .trim();
  return withoutQuery.length > 0 ? withoutQuery : null;
};

const LEADING_ENV_CMD_RE = /^env(?:\s+(?:-i|-0|-u\s+[A-Za-z_][A-Za-z0-9_]*|--unset=[A-Za-z_][A-Za-z0-9_]*))*(?:\s+|$)/u;
const LEADING_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)(?:\s+|$)/u;

const stripLeadingEnvFromCommand = (rawCommand: string): string | null => {
  const firstLine = rawCommand
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return null;
  }
  let remainder = firstLine;
  while (remainder.length > 0) {
    const nextAfterEnv = remainder.replace(LEADING_ENV_CMD_RE, "");
    if (nextAfterEnv !== remainder) {
      remainder = nextAfterEnv.trimStart();
      continue;
    }
    const nextAfterVar = remainder.replace(LEADING_ENV_VAR_RE, "");
    if (nextAfterVar !== remainder) {
      remainder = nextAfterVar.trimStart();
      continue;
    }
    break;
  }
  const cleaned = remainder.trim();
  return cleaned.length > 0 ? cleaned : null;
};

export const agyActivityFromToolCall = (call: Record<string, unknown>): string | null => {
  const rawName = call["name"];
  if (typeof rawName !== "string") {
    return null;
  }
  const name = rawName.trim();
  if (name.length === 0) {
    return null;
  }
  if (name === "exit_plan_mode" || name === "enter_plan_mode") {
    return "Plan";
  }
  const args = isRecord(call["args"]) ? call["args"] : null;
  if (args !== null) {
    const summary = firstUnquotedArg(args, ["toolSummary", "tool_summary"]);
    if (summary !== null) {
      return formatActivityPreview(summary);
    }
    if (name === "invoke_subagent") {
      const target = firstUnquotedArg(args, ["Role", "TypeName"]);
      return formatActivityPreview(target !== null ? `subagent ${target}` : name);
    }
    if (name === "swarm") {
      const action = firstUnquotedArg(args, ["action"]);
      const member = firstUnquotedArg(args, ["name"]);
      return formatActivityPreview(["swarm", action, member].filter((part): part is string => part !== null).join(" "));
    }
    if (name === "manage_task" || name === "manage_subagents") {
      const action = firstUnquotedArg(args, ["Action", "action"]);
      return formatActivityPreview(action !== null ? `${name} ${action}` : name);
    }
    if (name === "schedule") {
      const secs = firstUnquotedArg(args, ["DurationSeconds"]);
      const cron = firstUnquotedArg(args, ["CronExpression"]);
      const detail = secs !== null ? `${secs}s` : cron;
      return formatActivityPreview(detail !== null ? `schedule ${detail}` : name);
    }
    const query = firstUnquotedArg(args, AGY_SEARCH_KEYS);
    if (query !== null) {
      return formatActivityPreview(`${name} ${query}`);
    }
    const path = firstUnquotedArg(args, AGY_FILE_KEYS);
    if (path !== null) {
      const short = shortPathPreview(path);
      return formatActivityPreview(short !== null ? `${name} ${short}` : name);
    }
    const url = firstUnquotedArg(args, AGY_URL_KEYS);
    if (url !== null) {
      const clean = cleanUrlPreview(url);
      return formatActivityPreview(clean !== null ? `${name} ${clean}` : name);
    }
    const cmd = firstUnquotedArg(args, AGY_COMMAND_KEYS);
    if (cmd !== null) {
      const cleanCmd = stripLeadingEnvFromCommand(cmd);
      return formatActivityPreview(cleanCmd !== null ? `${name} ${cleanCmd}` : name);
    }
  }
  return formatActivityPreview(name);
};

const lastActivityFromCalls = (calls: readonly unknown[], excludePlanHandback = false): string | null => {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (!isRecord(call)) {
      continue;
    }
    if (excludePlanHandback && call["name"] === "enter_plan_mode") {
      continue;
    }
    const category = agyActivityFromToolCall(call);
    if (category !== null) {
      return category;
    }
  }
  return null;
};

const extractExitPlanHeading = (args: unknown): string | null => {
  if (!isRecord(args) || typeof args["plan"] !== "string" || args["plan"].length === 0) {
    return null;
  }
  let head = args["plan"].slice(0, MAX_PLAN_HEADING_SLICE).trim();
  if (head.startsWith('"')) {
    head = head.slice(1);
    if (head.endsWith('"')) {
      head = head.slice(0, -1);
    }
    head = head
      .replace(/\\r\\n|\\n|\\r/gu, "\n")
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, "\\");
  }
  for (const rawLine of head.split(/\r?\n/u)) {
    const cleaned = rawLine
      .replace(/^#+\s*/u, "")
      .replace(/`/gu, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (cleaned.length > 0) {
      return Array.from(cleaned).slice(0, MAX_STRING_CODE_POINTS).join("");
    }
  }
  return null;
};

const consumeTranscriptLine = (state: TranscriptScanState, line: string): void => {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(record)) {
    return;
  }
  const at = timestamp(record["created_at"]);
  if (record["type"] === "GENERIC") {
    if (state.turn?.status === "working" && at !== null && at > state.turn.observedAt) {
      state.turn = { ...state.turn, observedAt: at };
    }
    return;
  }
  if (record["type"] !== "PLANNER_RESPONSE") {
    return;
  }

  const rawModel = bounded(record["model"]);
  const stepModel = rawModel === "auto" ? null : rawModel;
  const calls = Array.isArray(record["tool_calls"]) ? record["tool_calls"] : [];

  if (isAgyWorkerModel(stepModel)) {
    state.workerModel = stepModel;
    const workerActivity = lastActivityFromCalls(calls, true);
    if (workerActivity !== null) {
      state.workerActivity = workerActivity;
    }
    const entersPlanMode = calls.some((call) => isRecord(call) && call["name"] === "enter_plan_mode");
    if (at === null) {
      return;
    }
    if (entersPlanMode) {
      if (state.turn !== null) {
        state.turn = {
          ...state.turn,
          observedAt: at >= state.turn.observedAt ? at : state.turn.observedAt,
          status: "stopped",
        };
      }
      state.pendingPlanTitle = null;
      return;
    }
    if (state.turn === null || state.turn.status === "stopped") {
      state.turn = {
        startedAt: at,
        observedAt: at,
        status: "working",
        title: state.pendingPlanTitle ?? AGY_WORKER_FALLBACK_TITLE,
      };
    } else if (at >= state.turn.observedAt) {
      state.turn = { ...state.turn, observedAt: at };
    }
    return;
  }

  if (stepModel !== null) {
    state.parentModel = stepModel;
  }
  const primaryActivity = lastActivityFromCalls(calls, false);
  if (primaryActivity !== null) {
    state.primaryActivity = primaryActivity;
  }
  if (state.turn?.status === "working") {
    state.turn = {
      ...state.turn,
      observedAt: at !== null && at >= state.turn.observedAt ? at : state.turn.observedAt,
      status: "stopped",
    };
  }
  for (const call of calls) {
    if (isRecord(call) && call["name"] === "exit_plan_mode") {
      state.pendingPlanTitle = extractExitPlanHeading(call["args"]) ?? AGY_WORKER_FALLBACK_TITLE;
    }
  }
};

export const createAgyWorkerResolver = () => {
  const cache = new Map<string, TranscriptScanState>();

  const scanTranscript = async (path: string): Promise<TranscriptScanState | null> => {
    let file: Awaited<ReturnType<typeof open>> | null = null;
    try {
      file = await open(path, "r");
      const stat = await file.stat();
      const previous = cache.get(path);
      const state: TranscriptScanState =
        previous !== undefined &&
        previous.inode === stat.ino &&
        previous.device === stat.dev &&
        stat.size >= previous.size &&
        (stat.size !== previous.size || stat.mtimeMs === previous.mtimeMs)
          ? { ...previous }
          : {
              inode: stat.ino,
              device: stat.dev,
              size: 0,
              mtimeMs: 0,
              offset: 0,
              skippingLine: false,
              parentModel: null,
              workerModel: null,
              pendingPlanTitle: null,
              primaryActivity: null,
              workerActivity: null,
              turn: null,
            };

      let position = state.offset;
      const end = Math.min(stat.size, position + READ_BUDGET);
      const buffer = Buffer.alloc(64 * 1024);
      let parts: Buffer[] = [];
      let lineBytes = state.skippingLine ? MAX_LINE_BYTES + 1 : 0;

      while (position < end) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position);
        if (bytesRead === 0) break;
        let start = 0;
        for (let i = 0; i < bytesRead; i += 1) {
          if (buffer[i] !== 10) continue;
          lineBytes += i - start;
          if (lineBytes <= MAX_LINE_BYTES) {
            parts.push(Buffer.from(buffer.subarray(start, i)));
            consumeTranscriptLine(state, Buffer.concat(parts).toString("utf8"));
          }
          parts = [];
          lineBytes = 0;
          state.skippingLine = false;
          start = i + 1;
          state.offset = position + start;
        }
        lineBytes += bytesRead - start;
        if (lineBytes <= MAX_LINE_BYTES) {
          parts.push(Buffer.from(buffer.subarray(start, bytesRead)));
        } else {
          parts = [];
        }
        position += bytesRead;
        if (lineBytes > MAX_LINE_BYTES) {
          state.offset = position;
          state.skippingLine = true;
        }
      }

      state.size = stat.size;
      state.mtimeMs = stat.mtimeMs;
      cache.set(path, state);
      const after = await file.stat();
      if (
        state.skippingLine ||
        state.offset !== stat.size ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs
      ) {
        return null;
      }
      return state;
    } catch {
      cache.delete(path);
      return null;
    } finally {
      await file?.close();
    }
  };

  return async (targets: readonly AgyWorkerTarget[]): Promise<Map<string, AgyPrimaryWorkerFacts>> => {
    if (targets.length === 0) {
      cache.clear();
      return new Map();
    }
    const activePaths = new Set<string>();
    const results = new Map<string, AgyPrimaryWorkerFacts>();

    for (const target of targets) {
      if (target.transcriptPath === null || target.transcriptPath.length === 0) {
        continue;
      }
      activePaths.add(target.transcriptPath);
      const scanned = await scanTranscript(target.transcriptPath);
      if (scanned === null) {
        continue;
      }
      const workerSessionId = agyWorkerSessionId(target.sessionId);
      const worker: AgyOrchestratorWorker | null =
        workerSessionId !== null && scanned.turn !== null
          ? {
              sessionId: workerSessionId,
              parentSessionId: target.sessionId,
              title: scanned.turn.title,
              model: scanned.workerModel,
              transcriptPath: target.transcriptPath,
              turn: {
                startedAt: scanned.turn.startedAt,
                observedAt: scanned.turn.observedAt,
                status: scanned.turn.status,
              },
            }
          : null;

      results.set(target.sessionId, {
        sessionId: target.sessionId,
        parentModel: scanned.parentModel,
        primaryActivity: scanned.primaryActivity,
        workerActivity: scanned.workerActivity,
        worker,
      });
    }

    for (const cachedPath of cache.keys()) {
      if (!activePaths.has(cachedPath)) {
        cache.delete(cachedPath);
      }
    }
    return results;
  };
};
