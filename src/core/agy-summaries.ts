/**
 * Antigravity (`agy`) SQLite summary-store and subagent-role helpers.
 *
 * External `agy` builds scrub internal `HookArgsCommon` fields (`parentConversationId`,
 * `rootConversationId`, `agentName`) before marshaling hook stdin payloads, while
 * persisting `parent_conversation_id`, `agent_name`, `status`, `not_fully_idle`, and
 * `killed` in `<appDataDir>/conversation_summaries.db` (WAL mode). Product directories
 * vary by surface (`antigravity-cli`, `antigravity`, `antigravity-ide`), derivable
 * from the `/brain/<conversationId>` path segment on hook/registry paths.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";

const MAX_ANCESTOR_HOPS = 16;
const MAX_STRING_CODE_POINTS = 256;
const SUBAGENT_CONVERSATION_RE = /Created the following subagent:\s*\{\s*"conversationId":\s*"([^"\s]+)"/u;

export type AgySummaryObservation = {
  sessionId: string;
  parentSessionId: string | null;
  rootSessionId: string | null;
  title: string | null;
  agentName: string | null;
  transcriptPath: string | null;
  status: "working" | "settled" | null;
  killed: boolean;
  lastModifiedAt: string | null;
};

export type AgySummaryTarget = {
  sessionId: string;
  isSubagent?: boolean;
  title: string | null;
  transcriptPath: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const boundString = (value: string): string => Array.from(value).slice(0, MAX_STRING_CODE_POINTS).join("");

const normalizeTitle = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length > 0 ? boundString(normalized) : null;
};

const firstNonEmptyString = (record: Record<string, unknown>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
};

const parseSqliteTimestamp = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  const normalized = value.includes(" ") ? value.replace(" ", "T") : value;
  const epochMs = Date.parse(normalized);
  if (!Number.isFinite(epochMs) || epochMs <= 0) {
    return null;
  }
  return new Date(epochMs).toISOString();
};

const toSqliteBool = (value: unknown): boolean => value === 1 || value === true || value === "1" || value === "true";

/**
 * Derive `<appDataDir>/conversation_summaries.db` from a path containing `/brain/`
 * (`transcriptPath` or `artifactDirectoryPath`) when that database exists, falling
 * back to `fallbackDatabasePath`.
 */
export const resolveAgyDatabasePath = (
  brainChildPath: string | null | undefined,
  fallbackDatabasePath: string | undefined,
  exists: (path: string) => boolean = existsSync,
): string | null => {
  if (typeof brainChildPath === "string" && brainChildPath.length > 0) {
    const marker = `${sep}brain${sep}`;
    const markerIndex = brainChildPath.indexOf(marker);
    if (markerIndex > 0) {
      const candidate = join(brainChildPath.slice(0, markerIndex), "conversation_summaries.db");
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  if (typeof fallbackDatabasePath === "string" && fallbackDatabasePath.length > 0) {
    return fallbackDatabasePath;
  }
  return null;
};

const walkRootAncestor = (
  parentQuery: ReturnType<Database["query"]>,
  conversationId: string,
  parentId: string,
): string | null => {
  const visited = new Set<string>([conversationId, parentId]);
  let rootId: string | null = null;
  let cursor: string | undefined = parentId;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cursor !== undefined; hop += 1) {
    const ancestorRow = parentQuery.get(cursor) as { parent_conversation_id: unknown } | null;
    const nextParent =
      ancestorRow !== null &&
      typeof ancestorRow.parent_conversation_id === "string" &&
      ancestorRow.parent_conversation_id.length > 0
        ? ancestorRow.parent_conversation_id
        : undefined;
    if (nextParent === undefined || visited.has(nextParent)) {
      break;
    }
    visited.add(nextParent);
    rootId = boundString(nextParent);
    cursor = nextParent;
  }
  return rootId;
};

/**
 * Backfill `parentConversationId`, `rootConversationId`, and `agentName` onto a
 * scrubbed Antigravity hook payload from `conversation_summaries.db`. Fail-open:
 * missing files, older schemas, or SQLite contention return `payload` unchanged.
 */
export const enrichAgyHookPayload = (
  payload: Record<string, unknown>,
  defaultDatabasePath: string,
): Record<string, unknown> => {
  if (firstNonEmptyString(payload, ["parentConversationId", "parent_conversation_id"]) !== undefined) {
    return payload;
  }
  const conversationId = firstNonEmptyString(payload, ["conversationId", "conversation_id", "session_id", "sessionId"]);
  if (conversationId === undefined) {
    return payload;
  }
  const pathHint = firstNonEmptyString(payload, [
    "transcriptPath",
    "transcript_path",
    "artifactDirectoryPath",
    "artifact_directory_path",
  ]);
  const databasePath = resolveAgyDatabasePath(pathHint, defaultDatabasePath);
  if (databasePath === null || !existsSync(databasePath)) {
    return payload;
  }

  let db: Database | null = null;
  try {
    db = new Database(databasePath, { readonly: true, create: false });
    const direct = db
      .query("SELECT parent_conversation_id, agent_name FROM conversation_summaries WHERE conversation_id = ?")
      .get(conversationId) as { parent_conversation_id: unknown; agent_name: unknown } | null;
    if (direct === null) {
      return payload;
    }
    const parentId =
      typeof direct.parent_conversation_id === "string" && direct.parent_conversation_id.length > 0
        ? direct.parent_conversation_id
        : undefined;
    if (parentId === undefined || parentId === conversationId) {
      return payload;
    }
    const agentName =
      typeof direct.agent_name === "string" && direct.agent_name.length > 0 ? direct.agent_name : undefined;
    const parentQuery = db.query("SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?");
    const rootId = walkRootAncestor(parentQuery, conversationId, parentId);

    return {
      ...payload,
      parentConversationId: parentId,
      ...(rootId !== null ? { rootConversationId: rootId } : {}),
      ...(agentName !== undefined ? { agentName } : {}),
    };
  } catch {
    return payload;
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close failures after read-only lookup.
      }
    }
  }
};

type SummaryDbRow = {
  conversation_id: unknown;
  title: unknown;
  agent_name: unknown;
  parent_conversation_id: unknown;
  status: unknown;
  not_fully_idle: unknown;
  killed: unknown;
  last_modified_time: unknown;
};

const REQUIRED_EXTENDED_COLUMNS = [
  "parent_conversation_id",
  "agent_name",
  "status",
  "not_fully_idle",
  "killed",
  "last_modified_time",
] as const;

const inferTranscriptPath = (appDataDir: string, sessionId: string): string | null => {
  const candidate = join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
  return Array.from(candidate).length <= MAX_STRING_CODE_POINTS && existsSync(candidate) ? candidate : null;
};

/**
 * Read Antigravity titles and summary lifecycle/lineage observations across each
 * target's product-specific `conversation_summaries.db` (re-queried per pass for WAL).
 */
export const readAgyDatabaseFacts = (
  targets: readonly AgySummaryTarget[],
  defaultDatabasePath: string | undefined,
): {
  titlesById: Map<string, string>;
  summaries: AgySummaryObservation[];
  summariesById: Map<string, AgySummaryObservation>;
} => {
  const titlesById = new Map<string, string>();
  const summaries: AgySummaryObservation[] = [];
  const summariesById = new Map<string, AgySummaryObservation>();
  if (targets.length === 0) {
    return { titlesById, summaries, summariesById };
  }

  const byDbPath = new Map<string, AgySummaryTarget[]>();
  for (const target of targets) {
    const dbPath = resolveAgyDatabasePath(target.transcriptPath, defaultDatabasePath);
    if (dbPath === null || dbPath.length === 0) {
      continue;
    }
    const group = byDbPath.get(dbPath);
    if (group === undefined) {
      byDbPath.set(dbPath, [target]);
    } else {
      group.push(target);
    }
  }

  for (const [dbPath, group] of byDbPath) {
    let db: Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, create: false });
      const tableInfo = db.query("PRAGMA table_info(conversation_summaries)").all() as Array<{ name: unknown }>;
      const columns = new Set(tableInfo.flatMap((col) => (typeof col.name === "string" ? [col.name] : [])));
      if (!columns.has("title")) {
        continue;
      }
      const hasExtended = REQUIRED_EXTENDED_COLUMNS.every((col) => columns.has(col));
      if (!hasExtended) {
        const statement = db.query("SELECT title FROM conversation_summaries WHERE conversation_id = ?");
        for (const target of group) {
          if (target.isSubagent === true && target.title !== null) {
            continue;
          }
          const row = statement.get(target.sessionId) as { title: unknown } | null;
          const title = row === null ? null : normalizeTitle(row.title);
          if (title !== null) {
            titlesById.set(target.sessionId, title);
          }
        }
        continue;
      }

      const targetIds = group.map((t) => t.sessionId);
      const byIdStmt = db.query(
        `SELECT conversation_id, title, agent_name, parent_conversation_id, status, not_fully_idle, killed, last_modified_time
           FROM conversation_summaries
          WHERE conversation_id IN (SELECT value FROM json_each(?))`,
      );
      const activeChildrenStmt = db.query(
        `SELECT conversation_id, title, agent_name, parent_conversation_id, status, not_fully_idle, killed, last_modified_time
           FROM conversation_summaries
          WHERE parent_conversation_id IN (SELECT value FROM json_each(?))
            AND killed = 0
            AND (status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle != 0)`,
      );
      const parentQuery = db.query(
        "SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?",
      );

      const rowsById = new Map<string, SummaryDbRow>();
      for (const row of byIdStmt.all(JSON.stringify(targetIds)) as SummaryDbRow[]) {
        if (typeof row.conversation_id === "string" && row.conversation_id.length > 0) {
          rowsById.set(row.conversation_id, row);
        }
      }

      // Discover up to two levels of active native subagents under registered targets.
      let frontier = [...targetIds];
      for (let depth = 0; depth < 2 && frontier.length > 0; depth += 1) {
        const nextFrontier: string[] = [];
        for (const child of activeChildrenStmt.all(JSON.stringify(frontier)) as SummaryDbRow[]) {
          if (typeof child.conversation_id === "string" && child.conversation_id.length > 0) {
            if (!rowsById.has(child.conversation_id)) {
              rowsById.set(child.conversation_id, child);
              nextFrontier.push(child.conversation_id);
            }
          }
        }
        frontier = nextFrontier;
      }

      const appDataDir = dirname(dbPath);
      const targetById = new Map(group.map((t) => [t.sessionId, t]));
      const orderedIds = [
        ...targetIds.filter((id) => rowsById.has(id)),
        ...[...rowsById.keys()].filter((id) => !targetById.has(id)),
      ];

      for (const sessionId of orderedIds) {
        const row = rowsById.get(sessionId);
        if (row === undefined) {
          continue;
        }
        const boundedId = boundString(sessionId);
        const title = normalizeTitle(row.title);
        const target = targetById.get(sessionId);
        if (target !== undefined && !(target.isSubagent === true && target.title !== null) && title !== null) {
          titlesById.set(boundedId, title);
        }

        const rawParent =
          typeof row.parent_conversation_id === "string" && row.parent_conversation_id.length > 0
            ? row.parent_conversation_id
            : null;
        const parentSessionId = rawParent !== null && rawParent !== sessionId ? boundString(rawParent) : null;
        const rootSessionId =
          parentSessionId !== null && rawParent !== null ? walkRootAncestor(parentQuery, sessionId, rawParent) : null;
        const agentName =
          typeof row.agent_name === "string" && row.agent_name.trim().length > 0
            ? boundString(row.agent_name.trim())
            : null;
        const killed = toSqliteBool(row.killed);
        const notFullyIdle = toSqliteBool(row.not_fully_idle);
        const status: AgySummaryObservation["status"] = killed
          ? "settled"
          : row.status === "CASCADE_RUN_STATUS_RUNNING" || notFullyIdle
            ? "working"
            : row.status === "CASCADE_RUN_STATUS_IDLE"
              ? "settled"
              : null;
        const observation: AgySummaryObservation = {
          sessionId: boundedId,
          parentSessionId,
          rootSessionId,
          title,
          agentName,
          transcriptPath: inferTranscriptPath(appDataDir, boundedId),
          status,
          killed,
          lastModifiedAt: parseSqliteTimestamp(row.last_modified_time),
        };
        summaries.push(observation);
        summariesById.set(boundedId, observation);
      }
    } catch {
      // Missing/corrupt/busy DB skips this database path for the current pass.
    } finally {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // Ignore close errors after read-only pass.
        }
      }
    }
  }

  return { titlesById, summaries, summariesById };
};

const unwrapRoleArg = (raw: unknown): string | null => {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  let unquoted = raw;
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") {
        unquoted = parsed;
      }
    } catch {
      // Keep raw string if not JSON-encoded.
    }
  }
  return normalizeTitle(unquoted);
};

/**
 * Extract `childConversationId -> Role` from `invoke_subagent` calls in a parent
 * Antigravity transcript tail (`PLANNER_RESPONSE` followed by `GENERIC` tool outputs).
 * Never retains `Prompt` or other arguments.
 */
export const agySubagentRolesFromTail = (tail: string): ReadonlyMap<string, string> => {
  const roles = new Map<string, string>();
  if (!tail.includes("invoke_subagent")) {
    return roles;
  }
  const lines = tail.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || !line.includes("PLANNER_RESPONSE") || !line.includes("invoke_subagent")) {
      continue;
    }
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
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex];
      if (!isRecord(call) || call["name"] !== "invoke_subagent" || !isRecord(call["args"])) {
        continue;
      }
      const role = unwrapRoleArg(call["args"]["Role"] ?? call["args"]["role"]);
      if (role === null) {
        continue;
      }
      const resultLine = lines[index + 1 + callIndex];
      if (resultLine === undefined || !resultLine.includes("Created the following subagent:")) {
        continue;
      }
      let resultParsed: unknown;
      try {
        resultParsed = JSON.parse(resultLine);
      } catch {
        continue;
      }
      if (
        !isRecord(resultParsed) ||
        resultParsed["type"] !== "GENERIC" ||
        typeof resultParsed["content"] !== "string"
      ) {
        continue;
      }
      const match = SUBAGENT_CONVERSATION_RE.exec(resultParsed["content"]);
      const childId = match?.[1];
      if (childId !== undefined && childId.length > 0) {
        roles.set(boundString(childId), role);
      }
    }
  }
  return roles;
};
