/**
 * Bounded decoder for hook payloads from the ten canonical providers —
 * Claude, Codex, Kimi, pi, oh-my-pi, zcode, the deepseek harness, grok, Qwen,
 * and Evener —
 * native payloads for the first three and zcode, shim-normalized canonical
 * events for pi, omp, and dsh. Grok's native payloads are camelCase-keyed
 * with snake_case event values; a small value-mapping branch (plus its
 * stop-reason and subagentType filters) is its only special case.
 *
 * A provider hook invokes the CLI with one JSON object on stdin. This module
 * maps the supported hook events onto normalized `RegistryEvent` values while
 * enforcing the privacy contract: only allowlisted fields are read, every
 * accepted string is capped at 256 Unicode code points, and the working
 * directory survives only as its basename. The allowlist includes the
 * provider-reported model id — it names a model, never user text. The
 * transcript path is the one verbatim path kept: the daemon needs it to
 * resolve a session's title from the transcript file later. Payloads with
 * missing identity, unknown hook names, or non-object shapes decode to zero
 * events.
 *
 * Two further Claude-only signals are classified in place, never stored: the
 * `run_in_background` boolean of a Bash tool input (a background shell arms
 * `BackgroundWorkStarted`, and `TaskStop` clears it) and the constant
 * `<task-notification>` prefix of a synthetic prompt (the only completion
 * signal a background shell produces). Command text and prompt bodies are
 * never inspected beyond these checks.
 */

import { basename } from "node:path";
import type { Provider, RegistryEvent } from "../protocol";
import { agyWorkerSessionId, isAgyOrchestratorModel, isAgyWorkerModel } from "./agy-workers";

/**
 * The only payload keys this decoder may read, as alias groups in priority
 * order (underscore spellings first, camel-case fallbacks after).
 */
const SAFE_FIELDS = {
  hookEventName: ["hook_event_name", "hookEventName"],
  sessionId: ["session_id", "sessionId"],
  agentId: ["agent_id", "agentId"],
  agentType: ["agent_type", "agentType", "agent_name"],
  source: ["source"],
  notificationType: ["notification_type", "notificationType"],
  toolName: ["tool_name", "toolName"],
  cwd: ["cwd"],
  title: ["title", "session_title", "sessionTitle"],
  transcriptPath: ["transcript_path", "transcriptPath"],
  model: ["model"],
  isInterrupt: ["is_interrupt", "isInterrupt"],
  reason: ["reason"],
} as const;

/**
 * Child identity for subagent events: Claude sends `agent_id`; Kimi payloads
 * carry only `agent_name` (official docs name no `agent_id`), so the first
 * non-empty allowlisted value among all three identifies the child.
 */
const CHILD_IDENTITY_FIELDS = [...SAFE_FIELDS.agentId, "agent_name"] as const;

const MAX_STRING_CODE_POINTS = 256;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Unicode-safe cap: count code points, never UTF-16 code units. */
const boundString = (value: string): string => Array.from(value).slice(0, MAX_STRING_CODE_POINTS).join("");

/**
 * First non-empty string among the allowlisted aliases, bounded. Non-string
 * and empty values count as absent.
 */
const firstAllowlistedString = (record: Record<string, unknown>, aliases: readonly string[]): string | undefined => {
  for (const alias of aliases) {
    const value = record[alias];
    if (typeof value === "string" && value.length > 0) {
      return boundString(value);
    }
  }
  return undefined;
};

/** First actual boolean among the allowlisted aliases. Non-boolean values count as absent. */
const firstAllowlistedBoolean = (record: Record<string, unknown>, aliases: readonly string[]): boolean | undefined => {
  for (const alias of aliases) {
    const value = record[alias];
    if (typeof value === "boolean") {
      return value;
    }
  }
  return undefined;
};

/** Only the basename of the allowlisted working directory survives. */
const projectFromCwd = (cwd: string | undefined): string | null => {
  if (cwd === undefined) {
    return null;
  }
  const base = basename(cwd);
  return base.length > 0 ? base : null;
};

const statusEvent = (
  kind:
    | "Activity"
    | "Attention"
    | "Stop"
    | "StopFailure"
    | "SessionEnd"
    | "SubagentStop"
    | "BackgroundWorkStarted"
    | "BackgroundWorkCleared",
  provider: Provider,
  sessionId: string,
  now: string,
): RegistryEvent => ({ kind, provider, sessionId, observedAt: now });

const TASK_NOTIFICATION_PREFIX = "<task-notification>";

/**
 * Claude delivers a finished background task as a synthetic prompt beginning
 * with the constant `<task-notification>` tag. Only that constant prefix is
 * ever compared; the prompt text itself is neither read further nor retained.
 */
const isTaskNotificationPrompt = (value: Record<string, unknown>): boolean => {
  const prompt = value["prompt"];
  return typeof prompt === "string" && prompt.startsWith(TASK_NOTIFICATION_PREFIX);
};

/**
 * Only the `run_in_background` boolean is read out of a tool input; command
 * text and every other argument are never inspected.
 */
const isBackgroundToolCall = (value: Record<string, unknown>): boolean => {
  const toolInput = value["tool_input"] ?? value["toolInput"];
  return isRecord(toolInput) && toolInput["run_in_background"] === true;
};

const sessionFacts = (
  provider: Provider,
  sessionId: string,
  value: Record<string, unknown>,
  now: string,
): Omit<Extract<RegistryEvent, { kind: "SessionObserved" }>, "kind"> => ({
  provider,
  sessionId,
  title: firstAllowlistedString(value, SAFE_FIELDS.title) ?? null,
  project: projectFromCwd(firstAllowlistedString(value, SAFE_FIELDS.cwd)),
  // zcode's transcript_path is a temp file deleted when the hook returns;
  // storing it would only mislead the titles resolver (zcode titles come
  // from its SQLite database instead).
  transcriptPath: provider === "zcode" ? null : (firstAllowlistedString(value, SAFE_FIELDS.transcriptPath) ?? null),
  model: firstAllowlistedString(value, SAFE_FIELDS.model) ?? null,
  observedAt: now,
});

const sessionStartEvent = (
  provider: Provider,
  sessionId: string,
  value: Record<string, unknown>,
  now: string,
): Extract<RegistryEvent, { kind: "SessionStart" }> => ({
  kind: "SessionStart",
  ...sessionFacts(provider, sessionId, value, now),
  ghosttyTerminalId: null,
});

const sessionObservedEvent = (
  provider: Provider,
  sessionId: string,
  value: Record<string, unknown>,
  now: string,
): Extract<RegistryEvent, { kind: "SessionObserved" }> => ({
  kind: "SessionObserved",
  ...sessionFacts(provider, sessionId, value, now),
});

/**
 * Grok's native envelope uses camelCase keys (allowlisted as aliases above)
 * with snake_case event values; this maps the values grok emits to the
 * canonical names the switch handles. `stop_cancelled` rides the Interrupt
 * case: an interrupted turn settles idle either way. `post_tool_use_failure`
 * is deliberately unmapped — a failed grok tool call is not a turn event.
 */
const GROK_EVENT_NAMES: Readonly<Record<string, string>> = {
  session_start: "SessionStart",
  user_prompt_submit: "UserPromptSubmit",
  pre_tool_use: "PreToolUse",
  post_tool_use: "PostToolUse",
  stop: "Stop",
  stop_failure: "StopFailure",
  stop_cancelled: "Interrupt",
  notification: "Notification",
  session_end: "SessionEnd",
};

const readAgyTranscriptPath = (record: Record<string, unknown>): string | null => {
  for (const alias of SAFE_FIELDS.transcriptPath) {
    const value = record[alias];
    if (typeof value === "string" && value.length > 0) {
      return Array.from(value).length <= MAX_STRING_CODE_POINTS ? value : null;
    }
  }
  return null;
};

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
  const transcriptPath = readAgyTranscriptPath(record);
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

  const workerModel = isAgyWorkerModel(model) ? model : null;
  const primaryModel = workerModel !== null ? null : model;
  const orchestratorModel = isAgyOrchestratorModel(primaryModel);
  const workerId = agyWorkerSessionId(sessionId);
  const workerObserved = (): Extract<RegistryEvent, { kind: "SubagentObserved" }>[] =>
    workerModel !== null && workerId !== null
      ? [
          {
            kind: "SubagentObserved",
            provider: "agy",
            sessionId: workerId,
            parentSessionId: sessionId,
            fallbackParentSessionId: null,
            title: null,
            project,
            transcriptPath,
            model: workerModel,
            observedAt: now,
          },
        ]
      : [];
  const workerStopIfPresent = (): RegistryEvent[] =>
    workerId !== null ? [statusEvent("SubagentStop", "agy", workerId, now)] : [];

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
          model: primaryModel,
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
          model: primaryModel,
          observedAt: now,
        },
        statusEvent("Activity", "agy", sessionId, now),
        ...(workerModel !== null && workerId !== null
          ? [...workerObserved(), statusEvent("Activity", "agy", workerId, now)]
          : orchestratorModel
            ? workerStopIfPresent()
            : []),
      ];
    case "PreToolUse": {
      const toolName = agyToolNameFrom(record);
      if (workerModel !== null && workerId !== null) {
        if (toolName === "ask_question") {
          return [
            statusEvent("Activity", "agy", sessionId, now),
            ...workerObserved(),
            statusEvent("Attention", "agy", workerId, now),
          ];
        }
        if (toolName === "enter_plan_mode") {
          return [statusEvent("Activity", "agy", sessionId, now)];
        }
        return [
          statusEvent("Activity", "agy", sessionId, now),
          ...workerObserved(),
          statusEvent("Activity", "agy", workerId, now),
        ];
      }
      return [
        toolName === "ask_question"
          ? statusEvent("Attention", "agy", sessionId, now)
          : statusEvent("Activity", "agy", sessionId, now),
        ...(orchestratorModel ? workerStopIfPresent() : []),
      ];
    }
    case "PostToolUse": {
      const toolName = agyToolNameFrom(record);
      if (workerModel !== null && workerId !== null) {
        return toolName === "enter_plan_mode"
          ? [statusEvent("Activity", "agy", sessionId, now), statusEvent("SubagentStop", "agy", workerId, now)]
          : [statusEvent("Activity", "agy", sessionId, now), statusEvent("Activity", "agy", workerId, now)];
      }
      return [statusEvent("Activity", "agy", sessionId, now), ...(orchestratorModel ? workerStopIfPresent() : [])];
    }
    case "Stop": {
      const reason = firstAllowlistedString(record, ["terminationReason", "termination_reason"]);
      const stopWorker = workerModel !== null || orchestratorModel ? workerStopIfPresent() : [];
      if (reason === "ERROR") {
        return [
          statusEvent("BackgroundWorkCleared", "agy", sessionId, now),
          statusEvent("StopFailure", "agy", sessionId, now),
          ...stopWorker,
        ];
      }
      if (firstAllowlistedBoolean(record, ["fullyIdle", "fully_idle"]) === false) {
        return [
          statusEvent("Activity", "agy", sessionId, now),
          statusEvent("BackgroundWorkStarted", "agy", sessionId, now),
        ];
      }
      return [
        statusEvent("BackgroundWorkCleared", "agy", sessionId, now),
        statusEvent("Stop", "agy", sessionId, now),
        ...stopWorker,
      ];
    }
    default:
      return [];
  }
};

/**
 * Decode one parsed native hook payload into zero or more normalized events.
 * Unknown hook names and invalid payloads return an empty sequence; nothing
 * throws into the hook caller.
 *
 * A payload whose `transcript_path` is explicitly null declares an ephemeral
 * thread: Codex Desktop's hidden ambient-suggestion sessions fire the same
 * SessionStart/UserPromptSubmit hooks as user threads but keep no transcript
 * and are never user-visible. They decode to zero events so they never reach
 * the registry or the grid. Providers that omit the field (Kimi) or always
 * send a real path (Claude) are unaffected. A real path is allowlisted and
 * retained so the daemon can resolve titles from the transcript file.
 */
export const decodeNativeHook = (provider: Provider, value: unknown, now: string): RegistryEvent[] => {
  if (!isRecord(value)) {
    return [];
  }
  if (provider === "agy") {
    return decodeAgyHook(value, now);
  }
  // Codex Desktop's hidden ambient-suggestion threads declare no transcript;
  // the drop is codex's contract. Other providers never send an explicit
  // null (shims omit absent fields), so they are unaffected.
  if (provider === "codex" && "transcript_path" in value && value["transcript_path"] === null) {
    return [];
  }
  const hookEventName = firstAllowlistedString(value, SAFE_FIELDS.hookEventName);
  if (hookEventName === undefined) {
    return [];
  }
  const sessionId = firstAllowlistedString(value, SAFE_FIELDS.sessionId);
  if (sessionId === undefined) {
    return [];
  }

  let hookName = hookEventName;
  if (provider === "grok") {
    // grok-native subagent sessions never fire SessionStart, so they never
    // register; every event from inside one carries subagentType, and
    // dropping it keeps a subagent's user_prompt_submit from late-joining a
    // phantom top-level row.
    if ("subagentType" in value) {
      return [];
    }
    const mapped = GROK_EVENT_NAMES[hookEventName];
    if (mapped === undefined) {
      return [];
    }
    // grok fires an observe-only Stop at session teardown; SessionEnd owns
    // the row's removal, so only genuine turn ends settle the tile.
    if (hookEventName === "stop") {
      const reason = firstAllowlistedString(value, SAFE_FIELDS.reason);
      if (reason !== undefined && reason !== "end_turn") {
        return [];
      }
    }
    hookName = mapped;
  }
  switch (hookName) {
    case "SessionStart": {
      // Codex and Claude re-fire SessionStart with source "compact" after
      // summarizing a live thread. That is not a new life: a SessionStart
      // would reset the row to idle and clear its done/unread ledgers,
      // dropping a working or finished card off the board until the next
      // turn. SessionObserved refreshes membership metadata only, so the
      // recorded lifecycle survives compaction (and a pruned row still
      // late-joins).
      if (firstAllowlistedString(value, SAFE_FIELDS.source) === "compact") {
        return [sessionObservedEvent(provider, sessionId, value, now)];
      }
      // Kimi emits SessionStart eagerly for blank Web pages, so a titleless
      // start is not evidence of a user-visible session — but the row still
      // registers: an idle, never-unread row is projection-invisible (the
      // abandoned page never becomes a tile and ages out via the prune), and
      // registering is what stores the start's model for the session's life.
      return [sessionStartEvent(provider, sessionId, value, now)];
    }
    case "SessionTitleChanged": {
      // Shim-pushed title (pi session_info_changed, dsh session/title). The
      // registry decides whether the row exists and the title differs.
      const title = firstAllowlistedString(value, SAFE_FIELDS.title);
      if (title === undefined) {
        return [];
      }
      return [{ kind: "SessionTitleChanged", provider, sessionId, title, observedAt: now }];
    }
    case "UserPromptSubmit": {
      // Every provider late-joins on a prompt: SessionObserved resurrects a
      // session whose SessionStart was missed or whose row was pruned while
      // the session lived on, and is a no-op for rows already registered.
      const observed = sessionObservedEvent(provider, sessionId, value, now);
      const activity = statusEvent("Activity", provider, sessionId, now);
      // A task-notification delivery is the only completion signal a Claude
      // background shell ever produces; it clears the outstanding flag.
      return provider === "claude" && isTaskNotificationPrompt(value)
        ? [observed, activity, statusEvent("BackgroundWorkCleared", provider, sessionId, now)]
        : [observed, activity];
    }
    case "PostToolUse":
      return [statusEvent("Activity", provider, sessionId, now)];
    case "PostToolUseFailure":
      // zcode and qwen have no interrupt event; a tool failure carrying
      // is_interrupt is the only signal. Tool-level failures without it are
      // not turn events. The `error` payload field is never read (privacy
      // contract).
      return (provider === "zcode" || provider === "qwen") &&
        firstAllowlistedBoolean(value, SAFE_FIELDS.isInterrupt) === true
        ? [statusEvent("Stop", provider, sessionId, now)]
        : [];
    case "PreToolUse": {
      // A pending AskUserQuestion blocks the turn on the user's answer, so its
      // start is the attention signal; the answering PostToolUse maps back to
      // Activity like every other tool. No provider fires PermissionRequest,
      // Notification, or TaskStarted for a foreground question.
      const toolName = firstAllowlistedString(value, SAFE_FIELDS.toolName);
      if (toolName === "AskUserQuestion") {
        return [statusEvent("Attention", provider, sessionId, now)];
      }
      const activity = statusEvent("Activity", provider, sessionId, now);
      // Background tracking is Claude-only: a Bash run_in_background call arms
      // it, and TaskStop (which receives no completion notification) clears it.
      if (provider !== "claude") {
        return [activity];
      }
      if (toolName === "Bash" && isBackgroundToolCall(value)) {
        return [activity, statusEvent("BackgroundWorkStarted", provider, sessionId, now)];
      }
      if (toolName === "TaskStop") {
        return [activity, statusEvent("BackgroundWorkCleared", provider, sessionId, now)];
      }
      return [activity];
    }
    case "PermissionRequest":
      return [statusEvent("Attention", provider, sessionId, now)];
    case "Notification":
      return firstAllowlistedString(value, SAFE_FIELDS.notificationType) === "permission_prompt"
        ? [statusEvent("Attention", provider, sessionId, now)]
        : [];
    case "Stop":
      return [statusEvent("Stop", provider, sessionId, now)];
    case "Interrupt":
      // Stop does not fire on interrupts, so Interrupt alone carries the
      // turn-ended signal — including a dismissed question prompt.
      return [statusEvent("Stop", provider, sessionId, now)];
    case "StopFailure":
      return [statusEvent("StopFailure", provider, sessionId, now)];
    case "SessionEnd":
      return [statusEvent("SessionEnd", provider, sessionId, now)];
    case "SubagentStart": {
      const childId = firstAllowlistedString(value, CHILD_IDENTITY_FIELDS);
      if (childId === undefined) {
        return [];
      }
      const agentType = firstAllowlistedString(value, SAFE_FIELDS.agentType) ?? null;
      return [
        {
          kind: "SubagentStart",
          provider,
          sessionId: childId,
          parentSessionId: sessionId,
          title: provider === "codex" && agentType === "default" ? null : agentType,
          project: projectFromCwd(firstAllowlistedString(value, SAFE_FIELDS.cwd)),
          model: null,
          observedAt: now,
        },
      ];
    }
    case "SubagentStop": {
      const childId = firstAllowlistedString(value, CHILD_IDENTITY_FIELDS);
      if (childId === undefined) {
        return [];
      }
      return [statusEvent("SubagentStop", provider, childId, now)];
    }
    default:
      return [];
  }
};
