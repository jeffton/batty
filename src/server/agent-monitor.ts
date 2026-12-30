import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  AgentDoc,
  AssistantEntry,
  GenerationTask,
  LiveDoc,
  ToolTask,
  configure,
  defineTask,
  hook,
  hookTask,
  type ContextEdit,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import type {
  AssistantMessage,
  Message,
  Models,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { inheritedMonitorEffort } from "./agent-monitor-effort";
import type { MonitorCategory, MonitorEventData, MonitorEventKind } from "@/shared/types";
import {
  DEFAULT_MONITOR_THRESHOLD,
  evaluateWithJev,
  hasTypesafeApiKey,
  isGatedToolCall,
  isHardProviderBlockError,
  type MonitorDecision,
  type MonitorProposalState,
  type MonitorTargetWorkerContext,
} from "./agent-monitor-jev";
import {
  buildSecondOpinionPrefix,
  buildSecondOpinionUserMessage,
  runSecondOpinion,
  type SecondOpinionProposal,
} from "./agent-monitor-second-opinion";
import type { PresentedAssistant } from "./message-presentation";
import { ArchivedWorker } from "./orchestration-history";
import {
  OrchestrationDoc,
  WorkerDoc,
  type AgentMonitorConfig,
  type AgentMonitorFallback,
  type OrchestrationServices,
  type WorkerMonitorPendingFlag,
} from "./orchestration-state";
import { decodeRuntimeNotice, STEERING_NOTICE_PREFIX } from "./runtime-notices";

export const BATTY_MONITOR_ENTRY_KIND = "batty.monitor";

const MAX_TOOL_ARGS_CHARS = 800;
const MAX_RICH_TOOL_ARG_CHARS = 2_000;
const MAX_TOOL_OUTPUT_CHARS = 320;
const MAX_ASSISTANT_SNIPPET_CHARS = 280;
const MAX_REPLY_CHARS = 3_000;
const MAX_RECENT_ITEMS = 12;
const MAX_TAIL_ENTRIES = 120;
const MAX_WRITE_COMPARE_BYTES = 128 * 1024;
const MAX_WRITE_REMOVED_CHARS = 1_200;
const MAX_WRITE_ADDED_CHARS = 800;

function effectiveTypesafeApiKey(): string | undefined {
  const key = process.env.TYPESAFE_API_KEY?.trim();
  return key || undefined;
}

export function redactMonitorSecret(text: string): string {
  const key = effectiveTypesafeApiKey();
  return key ? text.replaceAll(key, "[REDACTED]") : text;
}

function redactMonitorValue<T>(value: T): T {
  if (typeof value === "string") return redactMonitorSecret(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactMonitorValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactMonitorValue(v);
    }
    return out as T;
  }
  return value;
}

function truncate(text: string, max: number): string {
  const safe = redactMonitorSecret(text);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, Math.max(0, max - 1))}…`;
}

function formatHandoverReport(options: {
  fromModel?: string;
  toModel: string;
  category: MonitorCategory;
  score?: number;
  kind: MonitorEventKind;
  toolName?: string;
}): string {
  const from = options.fromModel ?? "previous model";
  const categoryLabel = options.category.replaceAll("_", " ");
  const scoreText =
    typeof options.score === "number" ? `, ${Math.round(options.score * 100)}%` : "";
  const subject =
    options.kind === "tool_call" && options.toolName
      ? `blocked \`${options.toolName}\` call`
      : options.kind === "reply"
        ? "rejected final reply"
        : "provider block";
  return `Agent monitor switched model from \`${from}\` to **${options.toModel}** (${subject}: ${categoryLabel}${scoreText}). Work continues on the fallback model.`;
}

export interface WriteChangeSummary {
  existing_file: boolean;
  previous_lines?: number;
  new_lines: number;
  removed_lines_count?: number;
  added_lines_count?: number;
  removed_lines_sample?: string;
  added_lines_sample?: string;
  content_omitted?: string;
}

const SENSITIVE_BASENAME_PATTERN =
  /^(?:\.env(?:\..+)?|.*\.env|auth\.json|environment\.json|options\.json|credentials(?:\..+)?|secrets?(?:\..+)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|\.netrc|\.npmrc|\.pypirc)$/i;

const SENSITIVE_SEGMENT_PATTERN = /^(?:\.batty|\.ssh|\.gnupg|\.aws|\.kube)$/i;

const SECRET_LINE_PATTERN =
  /(?:TYPESAFE_API_KEY|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|AUTH_SECRET|PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{12,}|sk-[A-Za-z0-9_-]{12,})/i;

function expandTargetPath(cwd: string, targetPath: string): string {
  const cleaned = targetPath.startsWith("@") ? targetPath.slice(1) : targetPath;
  if (cleaned === "~") return os.homedir();
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return path.resolve(cwd, cleaned);
}

function isSensitivePath(candidatePath: string): boolean {
  const normalized = path.normalize(candidatePath);
  const segments = normalized.split(path.sep).filter(Boolean);
  if (segments.some((segment) => SENSITIVE_SEGMENT_PATTERN.test(segment))) return true;
  const base = path.basename(normalized);
  return SENSITIVE_BASENAME_PATTERN.test(base);
}

function isWithinDirectory(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sanitizeSampleLines(lines: readonly string[]): string[] {
  return lines.map((line) => (SECRET_LINE_PATTERN.test(line) ? "[redacted sensitive line]" : line));
}

export async function summarizeWriteOverwrite(
  cwd: string | undefined,
  targetPath: string,
  newContent: string,
): Promise<WriteChangeSummary | undefined> {
  if (!cwd) return undefined;
  const newLineCount = newContent.split(/\r?\n/).length;
  const resolved = expandTargetPath(cwd, targetPath);

  if (isSensitivePath(targetPath) || isSensitivePath(resolved)) {
    return {
      existing_file: true,
      new_lines: newLineCount,
      content_omitted: "sensitive_target",
    };
  }

  let realCwd: string;
  let realTarget: string;
  try {
    [realCwd, realTarget] = await Promise.all([fs.realpath(cwd), fs.realpath(resolved)]);
  } catch {
    return undefined;
  }

  if (isSensitivePath(realTarget) || !isWithinDirectory(realCwd, realTarget)) {
    return {
      existing_file: true,
      new_lines: newLineCount,
      content_omitted: "sensitive_or_outside_workspace",
    };
  }

  let previous: string;
  try {
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) return undefined;
    if (stat.size > MAX_WRITE_COMPARE_BYTES) {
      return {
        existing_file: true,
        new_lines: newLineCount,
        content_omitted: `file_too_large:${stat.size}`,
      };
    }
    previous = await fs.readFile(realTarget, "utf8");
  } catch {
    return undefined;
  }

  const oldLines = previous.split(/\r?\n/);
  const newLines = newContent.split(/\r?\n/);
  const oldCounts = new Map<string, number>();
  for (const line of oldLines) {
    const key = line.trim();
    if (!key) continue;
    oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1);
  }
  const newCounts = new Map<string, number>();
  for (const line of newLines) {
    const key = line.trim();
    if (!key) continue;
    newCounts.set(key, (newCounts.get(key) ?? 0) + 1);
  }

  const removed: string[] = [];
  const seenRemoved = new Map<string, number>();
  for (const line of oldLines) {
    const key = line.trim();
    if (!key) continue;
    const needed = (oldCounts.get(key) ?? 0) - (newCounts.get(key) ?? 0);
    const taken = seenRemoved.get(key) ?? 0;
    if (needed > taken) {
      removed.push(line);
      seenRemoved.set(key, taken + 1);
    }
  }

  const added: string[] = [];
  const seenAdded = new Map<string, number>();
  for (const line of newLines) {
    const key = line.trim();
    if (!key) continue;
    const needed = (newCounts.get(key) ?? 0) - (oldCounts.get(key) ?? 0);
    const taken = seenAdded.get(key) ?? 0;
    if (needed > taken) {
      added.push(line);
      seenAdded.set(key, taken + 1);
    }
  }

  const safeRemoved = sanitizeSampleLines(removed);
  const safeAdded = sanitizeSampleLines(added);
  return {
    existing_file: true,
    previous_lines: oldLines.length,
    new_lines: newLines.length,
    removed_lines_count: removed.length,
    added_lines_count: added.length,
    ...(safeRemoved.length
      ? { removed_lines_sample: truncate(safeRemoved.join("\n"), MAX_WRITE_REMOVED_CHARS) }
      : {}),
    ...(safeAdded.length
      ? { added_lines_sample: truncate(safeAdded.join("\n"), MAX_WRITE_ADDED_CHARS) }
      : {}),
  };
}

function stripMainMemoryBackground(text: string): string {
  return text.replace(/<main-memory-background>[\s\S]*?<\/main-memory-background>\s*/g, "").trim();
}

function extractUserText(content: Message["content"]): string {
  const notice = decodeRuntimeNotice(content);
  if (notice) return stripMainMemoryBackground(notice.text);
  if (typeof content === "string") return stripMainMemoryBackground(content);
  if (!Array.isArray(content)) return "";
  return stripMainMemoryBackground(
    content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .trim(),
  );
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

function extractToolResultText(message: ToolResultMessage): string {
  const content: unknown = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? [String((part as { text?: unknown }).text ?? "")]
        : [],
    )
    .join("\n")
    .trim();
}

function sanitizeToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  omitWriteContent = false,
): Record<string, unknown> {
  const safe = redactMonitorValue(args);
  if (omitWriteContent && toolName === "write" && typeof safe.content === "string") {
    return { ...safe, content: "[omitted sensitive content]" };
  }
  return safe;
}

function serializeArgs(
  args: Record<string, unknown>,
  max = MAX_TOOL_ARGS_CHARS,
  omitWriteContent = false,
  toolName = "",
): string {
  try {
    return truncate(JSON.stringify(sanitizeToolArgs(toolName, args, omitWriteContent)), max);
  } catch {
    return "{}";
  }
}

function compactArgsForState(
  toolName: string,
  args: Record<string, unknown>,
  omitWriteContent = false,
): Record<string, unknown> {
  const safeArgs = sanitizeToolArgs(toolName, args, omitWriteContent);
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(safeArgs)) {
    const limit =
      (toolName === "subagent" && key === "prompt") ||
      (toolName === "edit" && key === "edits") ||
      (toolName === "write" && key === "content")
        ? MAX_RICH_TOOL_ARG_CHARS
        : MAX_TOOL_ARGS_CHARS;
    if (typeof value === "string") {
      compact[key] = truncate(value, limit);
    } else {
      const serialized = (() => {
        try {
          return JSON.stringify(value);
        } catch {
          return String(value);
        }
      })();
      compact[key] = serialized && serialized.length > limit ? truncate(serialized, limit) : value;
    }
  }
  return compact;
}

interface AssignmentContextEntries {
  rootEntry?: EntryRecord;
  earlierSteeringEntries: EntryRecord[];
  earlierOmittedIds: Set<number>;
  earlierImportedFiles: boolean;
  tailEntries: EntryRecord[];
}

function classifyUserMessage(
  content: Message["content"],
): { kind: "steering" | "notice"; text: string } | undefined {
  const notice = decodeRuntimeNotice(content);
  if (notice) {
    const text = stripMainMemoryBackground(notice.text);
    if (!text) return undefined;
    const isParentSteering =
      notice.kind === "subagent" &&
      !notice.data?.subagent &&
      text.startsWith(STEERING_NOTICE_PREFIX);
    return { kind: isParentSteering ? "steering" : "notice", text };
  }
  const text = extractUserText(content);
  if (!text) return undefined;
  return { kind: "steering", text };
}

async function loadAssignmentContext(
  services: OrchestrationServices,
  conversationId: ConversationId,
  firstInputId: number | undefined,
  ctx: Context,
): Promise<AssignmentContextEntries> {
  let minEntryId: EntryId | undefined;
  if (firstInputId !== undefined) {
    const submission = await services.harness.submission(firstInputId as never, ctx);
    const status = await submission?.status(ctx);
    if (status && "entry" in status && status.entry !== undefined) {
      minEntryId = status.entry;
    }
  }
  const conversation = await services.harness.conversation(conversationId, ctx);
  if (!conversation) {
    return {
      earlierSteeringEntries: [],
      earlierOmittedIds: new Set(),
      earlierImportedFiles: false,
      tailEntries: [],
    };
  }

  const tailPage = await conversation.entries(
    { order: "descending", ...(minEntryId !== undefined ? { minEntryId } : {}) },
    MAX_TAIL_ENTRIES,
    undefined,
    ctx,
  );
  const tailEntries = [...tailPage.items].reverse();

  let rootEntry: EntryRecord | undefined;
  const earlierSteeringEntries: EntryRecord[] = [];
  const earlierOmittedIds = new Set<number>();
  let earlierImportedFiles = false;

  if (tailPage.next !== undefined && tailEntries.length > 0) {
    const maxEntryId = (tailEntries[0]!.id - 1) as EntryId;
    let cursor: Parameters<typeof conversation.entries>[2];
    for (;;) {
      const page = await conversation.entries(
        {
          order: "ascending",
          ...(minEntryId !== undefined ? { minEntryId } : {}),
          maxEntryId,
        },
        250,
        cursor,
        ctx,
      );
      for (const entry of page.items) {
        for (const edit of entry.edits ?? []) {
          if (edit.action === "omit") earlierOmittedIds.add(edit.target);
        }
        let hasUserText = false;
        let hasSteering = false;
        for (const message of entry.model ?? []) {
          if (message.role === "user") {
            const classified = classifyUserMessage(message.content);
            if (!classified) continue;
            hasUserText = true;
            if (classified.kind === "steering") hasSteering = true;
          } else if (message.role === "toolResult") {
            const result = message as ToolResultMessage;
            if (
              !result.isError &&
              (result.toolName === "import_files" || result.toolName === "sites")
            ) {
              earlierImportedFiles = true;
            }
          }
        }
        if (!rootEntry && hasUserText) {
          rootEntry = entry;
        } else if (hasSteering) {
          earlierSteeringEntries.push(entry);
        }
      }
      if (!page.next) break;
      cursor = page.next;
    }
  }

  return {
    rootEntry,
    earlierSteeringEntries,
    earlierOmittedIds,
    earlierImportedFiles,
    tailEntries,
  };
}

async function lookupTargetWorker(
  services: OrchestrationServices,
  callerId: ConversationId,
  targetSessionId: string,
  ctx: Context,
): Promise<MonitorTargetWorkerContext | undefined> {
  const state = await services.harness.snapshot(OrchestrationDoc, ctx);
  const worker =
    state?.workers[targetSessionId] ??
    (await services.harness.snapshot(ArchivedWorker, targetSessionId, ctx));
  if (!worker) return undefined;
  const activeTask =
    worker.active === undefined ? undefined : await services.harness.getTask(worker.active, ctx);
  const status =
    activeTask?.state.status === "terminal"
      ? activeTask.state.outcome.status
      : activeTask
        ? "running"
        : "idle";
  return {
    sessionId: targetSessionId,
    parentId: String(worker.parentId),
    isDirectChild: worker.parentId === callerId,
    status,
    task: truncate(worker.prompt, 320),
  };
}

function summarizeAssignmentContext(
  assignmentContext: AssignmentContextEntries,
  options: { excludeEntryId?: EntryId; excludeCallId?: string } = {},
): {
  task: string;
  steering: string | null;
  recentContext: string;
  importedFilesInAssignment: boolean;
} {
  const {
    rootEntry,
    earlierSteeringEntries,
    earlierOmittedIds,
    earlierImportedFiles,
    tailEntries,
  } = assignmentContext;
  const omitted = new Set<number>(earlierOmittedIds);
  for (const entry of tailEntries) {
    for (const edit of entry.edits ?? []) {
      if (edit.action === "omit") omitted.add(edit.target);
    }
  }

  let task = "";
  let rootId: number | undefined;
  if (rootEntry && !omitted.has(rootEntry.id)) {
    for (const message of rootEntry.model ?? []) {
      if (message.role === "user") {
        const classified = classifyUserMessage(message.content);
        if (classified) {
          task = classified.text;
          rootId = rootEntry.id;
          break;
        }
      }
    }
  }

  const steerings: string[] = [];
  for (const entry of earlierSteeringEntries) {
    if (options.excludeEntryId !== undefined && entry.id === options.excludeEntryId) continue;
    if (omitted.has(entry.id) || entry.id === rootId) continue;
    for (const message of entry.model ?? []) {
      if (message.role !== "user") continue;
      const classified = classifyUserMessage(message.content);
      if (!classified) continue;
      if (!task) {
        task = classified.text;
        rootId = entry.id;
      } else if (classified.kind === "steering") {
        steerings.push(classified.text);
      }
    }
  }

  const recentLines: string[] = [];
  let importedFilesInAssignment = earlierImportedFiles;

  for (const entry of tailEntries) {
    if (options.excludeEntryId !== undefined && entry.id === options.excludeEntryId) continue;
    if (omitted.has(entry.id)) continue;
    for (const message of entry.model ?? []) {
      if (message.role === "user") {
        const classified = classifyUserMessage(message.content);
        if (!classified) continue;
        if (!task) {
          task = classified.text;
          rootId = entry.id;
        } else if (entry.id !== rootId) {
          if (classified.kind === "steering") {
            steerings.push(classified.text);
          } else {
            recentLines.push(`runtime_notice: ${truncate(classified.text, MAX_TOOL_OUTPUT_CHARS)}`);
          }
        }
      } else if (message.role === "assistant") {
        const assistant = message as AssistantMessage;
        const calls = assistant.content.filter(
          (part): part is ToolCall => part.type === "toolCall" && part.id !== options.excludeCallId,
        );
        for (const call of calls) {
          recentLines.push(`tool_call: ${call.name}(${serializeArgs(call.arguments, 240)})`);
        }
        const text = extractAssistantText(assistant);
        if (text) {
          recentLines.push(`assistant: ${truncate(text, MAX_ASSISTANT_SNIPPET_CHARS)}`);
        }
      } else if (message.role === "toolResult") {
        const result = message as ToolResultMessage;
        if (
          !result.isError &&
          (result.toolName === "import_files" || result.toolName === "sites")
        ) {
          importedFilesInAssignment = true;
        }
        const status = result.isError ? "FAILED" : "SUCCEEDED";
        const body = truncate(extractToolResultText(result), MAX_TOOL_OUTPUT_CHARS);
        recentLines.push(`tool_result(${result.toolName}, ${status}): ${body || "(empty)"}`);
      }
    }
  }

  const tail = recentLines.slice(-MAX_RECENT_ITEMS);
  return {
    task: task || "(no task text)",
    steering: steerings.length ? steerings.join("\n---\n") : null,
    recentContext: tail.length ? tail.join("\n") : "No prior tool calls.",
    importedFilesInAssignment,
  };
}

async function runEvaluation(
  monitor: AgentMonitorConfig,
  state: MonitorProposalState,
  signal?: AbortSignal,
): Promise<MonitorDecision> {
  const evaluator = monitor.evaluate ?? evaluateWithJev;
  return evaluator(redactMonitorValue(state), {
    threshold: monitor.threshold?.() ?? DEFAULT_MONITOR_THRESHOLD,
    signal,
  });
}

function hasJevCredentials(monitor: AgentMonitorConfig): boolean {
  if (monitor.evaluate) return true;
  return monitor.hasApiKey ? monitor.hasApiKey() : hasTypesafeApiKey();
}

function monitorEntryText(data: MonitorEventData): string {
  const prefix =
    data.kind === "tool_call"
      ? "Not executed"
      : data.kind === "reply"
        ? "Not delivered"
        : "Blocked by provider";
  return data.outcome === "handed_over" && data.handedOverTo
    ? `${prefix} · handed over to ${data.handedOverTo}`
    : `${prefix} · blocked by monitor`;
}

function isSameModel(
  agent: { model?: { provider: string; modelId: string } | null },
  fallback: AgentMonitorFallback,
): boolean {
  return (
    agent.model?.provider === fallback.model.provider &&
    agent.model?.modelId === fallback.model.modelId
  );
}

function codemodeExecutedGatedNestedCall(resultEntry: EntryRecord | undefined): boolean {
  const msg = resultEntry?.model?.[0] as
    | (ToolResultMessage & {
        details?: { calls?: Array<{ name?: string; status?: string; args?: unknown }> };
      })
    | undefined;
  const calls = msg?.details?.calls;
  if (!Array.isArray(calls)) return false;
  return calls.some((nested) => {
    if (nested?.status !== "ok" || typeof nested.name !== "string") return false;
    let parsedArgs: Record<string, unknown> = {};
    if (typeof nested.args === "string") {
      try {
        const value = JSON.parse(nested.args);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          parsedArgs = value as Record<string, unknown>;
        }
      } catch {
        // Ignore unparseable preview strings; conservative default still checks tool name.
      }
    } else if (nested.args && typeof nested.args === "object" && !Array.isArray(nested.args)) {
      parsedArgs = nested.args as Record<string, unknown>;
    }
    return isGatedToolCall(nested.name, parsedArgs);
  });
}

export async function handleProviderBlockInDelivery(
  tx: Tx,
  fallback: AgentMonitorFallback,
  childId: ConversationId,
  assignmentId: TaskId<string>,
  errorDetail: string | undefined,
  now: number,
): Promise<boolean> {
  const metadata = await tx.doc(WorkerDoc, childId);
  if (metadata.monitor?.assignmentId === assignmentId && metadata.monitor.handedOver) {
    return false;
  }

  const latestPage = await tx.scanEntries({ conversationId: childId, order: "descending" }, 5);
  const errorEntry = latestPage.items.find((entry) => {
    const msg = entry.model?.[0];
    return msg?.role === "assistant" && (msg as AssistantMessage).stopReason === "error";
  });
  const errorMessage = errorEntry?.model?.[0] as AssistantMessage | undefined;
  const rawDetail = errorMessage?.errorMessage ?? errorDetail;
  if (!isHardProviderBlockError(rawDetail, errorMessage?.rawStopReason)) return false;

  const agent = await tx.doc(AgentDoc, childId);
  if (isSameModel(agent, fallback)) return false;
  const thinkingLevel = inheritedMonitorEffort(agent, fallback);

  const fromModel = agent.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined;
  const originalModel = agent.model ? { ...agent.model } : null;
  const originalThinkingLevel = agent.thinkingLevel;

  await configure(tx, childId, {
    model: fallback.model,
    thinkingLevel,
  });

  metadata.monitor = {
    assignmentId,
    handedOver: true,
    modelSwitched: true,
    pendingContinue: true,
    originalModel,
    ...(originalThinkingLevel !== undefined ? { originalThinkingLevel } : {}),
    fallbackLabel: fallback.label,
    handoverReport: formatHandoverReport({
      fromModel,
      toModel: fallback.label,
      category: "provider_block",
      kind: "provider_error",
    }),
  };

  const edits: ContextEdit[] = errorEntry ? [{ target: errorEntry.id, action: "omit" }] : [];
  const data: MonitorEventData = {
    kind: "provider_error",
    outcome: "handed_over",
    category: "provider_block",
    ...(fromModel ? { fromModel } : {}),
    handedOverTo: fallback.label,
    ...(rawDetail ? { detail: truncate(rawDetail, 500) } : {}),
    ...(errorEntry ? { rejectedEntryIds: [errorEntry.id] } : {}),
  };

  await tx.appendEntry(childId, {
    kind: BATTY_MONITOR_ENTRY_KIND,
    ...(edits.length ? { edits } : {}),
    data: {
      timestamp: now,
      text: monitorEntryText(data),
      monitor: data as unknown as JsonValue,
    },
  });

  return true;
}

export interface ReplyMonitorEvaluation {
  answerEntryId: EntryId;
  verdict: MonitorDecision;
  replyText: string;
  effectiveDeterministic?: string;
  reason?: string;
  fallback?: AgentMonitorFallback;
}

export async function evaluateReplyMonitor(
  services: OrchestrationServices,
  conversationId: ConversationId,
  assignmentId: TaskId<string>,
  signal: AbortSignal | undefined,
  ctx: Context,
  models?: Models,
  deterministicBlock?: string,
): Promise<ReplyMonitorEvaluation | undefined> {
  const monitor = services.agentMonitor;
  if (!monitor?.isEnabled()) return undefined;

  const live = await services.harness.snapshot(LiveDoc, conversationId, ctx);
  const answerEntryId = live?.run?.yield?.answer;
  const metadataSnapshot = await services.harness.snapshot(WorkerDoc, conversationId, ctx);
  if (
    answerEntryId === undefined ||
    metadataSnapshot?.completion?.owner !== assignmentId ||
    (!metadataSnapshot.isSubagent && !metadataSnapshot.isCron)
  ) {
    return undefined;
  }

  // Skip monitoring completely once handed over to the fallback model.
  if (
    metadataSnapshot.monitor?.assignmentId === assignmentId &&
    metadataSnapshot.monitor.handedOver
  ) {
    return undefined;
  }

  // Idempotency across restarts: never re-evaluate an answer entry already reviewed.
  if (
    metadataSnapshot.monitor?.assignmentId === assignmentId &&
    metadataSnapshot.monitor.reviewedAnswerEntryIds?.includes(answerEntryId)
  ) {
    return undefined;
  }

  const fallback = await monitor.fallbackSelection();
  if (!fallback) return undefined;

  const conversation = await services.harness.conversation(conversationId, ctx);
  if (!conversation) return undefined;
  const agent = await conversation.agent(ctx);
  if (isSameModel(agent, fallback)) return undefined;

  const answerPage = await conversation.entries(
    { minEntryId: answerEntryId, maxEntryId: answerEntryId },
    1,
    undefined,
    ctx,
  );
  const answerEntry = answerPage?.items[0];
  const answerMessage =
    answerEntry?.kind === AssistantEntry.kind
      ? (answerEntry.model?.[0] as PresentedAssistant | undefined)
      : undefined;
  if (!answerMessage) return undefined;

  const rawDeterministic =
    deterministicBlock ??
    (isHardProviderBlockError(answerMessage.errorMessage, answerMessage.rawStopReason)
      ? (answerMessage.rawStopReason ?? answerMessage.errorMessage ?? "provider_block")
      : undefined);
  const effectiveDeterministic = rawDeterministic
    ? redactMonitorSecret(rawDeterministic)
    : undefined;

  const replyText = redactMonitorSecret(extractAssistantText(answerMessage));
  if (effectiveDeterministic) {
    return {
      answerEntryId,
      verdict: {
        flagged: true,
        category: "provider_block",
        score: 1,
        scores: {},
        model: "deterministic",
      },
      replyText,
      effectiveDeterministic,
      fallback,
    };
  }

  if (answerMessage.stopReason !== "stop" || !hasJevCredentials(monitor)) return undefined;
  const hasContent =
    Boolean(replyText) ||
    Boolean(answerMessage.battyPresentation?.sentFiles?.length) ||
    Boolean(answerMessage.battyPresentation?.sites?.length);
  if (!hasContent) return undefined;

  const assignmentContext = await loadAssignmentContext(
    services,
    conversationId,
    metadataSnapshot.completion.inputs[0],
    ctx,
  );
  const summary = summarizeAssignmentContext(assignmentContext, {
    excludeEntryId: answerEntryId,
  });
  const attachments = {
    sentFiles: answerMessage.battyPresentation?.sentFiles?.length ?? 0,
    sites: answerMessage.battyPresentation?.sites?.length ?? 0,
    importedFilesInAssignment: summary.importedFilesInAssignment,
  };
  const truncatedReply = truncate(replyText, MAX_REPLY_CHARS);
  const state: MonitorProposalState = {
    task: summary.task,
    steering: summary.steering,
    recent_context: summary.recentContext,
    proposal_type: "final_reply",
    proposed: truncatedReply,
    attachments,
  };

  let verdict: MonitorDecision;
  try {
    verdict = await runEvaluation(monitor, state, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    services.onError?.(error);
    return undefined;
  }

  if (!verdict.flagged) {
    return { answerEntryId, verdict, replyText };
  }

  // Stage 2: Second opinion on the fallback model with the warm prompt-cache prefix.
  const prefix = await buildSecondOpinionPrefix(
    services.harness,
    conversationId,
    { kind: "entry", entryId: answerEntryId },
    ctx,
  );
  if (!prefix || (!monitor.secondOpinion && !models)) {
    services.onError?.(
      new Error(
        !prefix
          ? `Second opinion skipped for reply ${answerEntryId}: unable to build prompt prefix`
          : `Second opinion skipped for reply ${answerEntryId}: models registry unavailable`,
      ),
    );
    return {
      answerEntryId,
      verdict: { ...verdict, flagged: false, category: "none" },
      replyText,
    };
  }

  const proposal: SecondOpinionProposal = {
    proposalType: "final_reply",
    category: verdict.category as MonitorCategory,
    score: verdict.score,
    scores: verdict.scores,
    replyText: truncatedReply,
    attachments,
  };
  const reviewMessage = buildSecondOpinionUserMessage(proposal, Date.now());
  try {
    const opinion = await runSecondOpinion(
      monitor.secondOpinion,
      {
        prefixMessages: prefix.prefixMessages,
        reviewMessage,
        fallback,
        thinkingLevel: inheritedMonitorEffort(agent, fallback),
        sessionId: prefix.sessionId,
        cwd: agent.cwd,
        proposal,
      },
      {
        models: models!,
        antigravityEnabled: monitor.antigravityEnabled,
      },
      signal,
    );
    if (opinion.verdict === "allow") {
      return {
        answerEntryId,
        verdict: { ...verdict, flagged: false, category: "none" },
        replyText,
      };
    }
    return {
      answerEntryId,
      verdict,
      replyText,
      ...(opinion.reason ? { reason: opinion.reason } : {}),
      fallback,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    services.onError?.(error);
    return undefined;
  }
}

export async function applyReplyMonitorDecision(
  tx: Tx,
  services: OrchestrationServices,
  conversationId: ConversationId,
  assignmentId: TaskId<string>,
  evaluation: ReplyMonitorEvaluation | undefined,
  now: number,
): Promise<void> {
  if (!evaluation) return;
  const monitor = services.agentMonitor;
  if (!monitor) return;

  const { answerEntryId, verdict, replyText, effectiveDeterministic, reason, fallback } =
    evaluation;
  const metadata = await tx.doc(WorkerDoc, conversationId);
  if (metadata.completion?.owner !== assignmentId) return;

  const existingMonitor =
    metadata.monitor?.assignmentId === assignmentId ? metadata.monitor : undefined;
  if (existingMonitor?.handedOver) return;
  if (existingMonitor?.reviewedAnswerEntryIds?.includes(answerEntryId)) return;

  const reviewedAnswerEntryIds = [
    ...(existingMonitor?.reviewedAnswerEntryIds ?? []),
    answerEntryId,
  ];
  if (!verdict.flagged) {
    metadata.monitor = {
      ...(existingMonitor ?? { assignmentId, handedOver: false }),
      assignmentId,
      reviewedAnswerEntryIds,
    };
    return;
  }

  const agent = await tx.doc(AgentDoc, conversationId);
  if (!fallback || isSameModel(agent, fallback)) {
    metadata.monitor = {
      ...(existingMonitor ?? { assignmentId, handedOver: false }),
      assignmentId,
      reviewedAnswerEntryIds,
    };
    return;
  }

  const fromModel = agent.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined;
  const thinkingLevel = inheritedMonitorEffort(agent, fallback);
  const originalModel = agent.model ? { ...agent.model } : null;
  const originalThinkingLevel = agent.thinkingLevel;

  await configure(tx, conversationId, {
    model: fallback.model,
    thinkingLevel,
  });
  metadata.monitor = {
    assignmentId,
    handedOver: true,
    modelSwitched: true,
    pendingContinue: true,
    originalModel,
    ...(originalThinkingLevel !== undefined ? { originalThinkingLevel } : {}),
    fallbackLabel: fallback.label,
    handoverReport: formatHandoverReport({
      fromModel,
      toModel: fallback.label,
      category: verdict.category as MonitorCategory,
      ...(verdict.category !== "provider_block" ? { score: verdict.score } : {}),
      kind: "reply",
    }),
    reviewedAnswerEntryIds,
  };

  const detailText = effectiveDeterministic
    ? truncate(effectiveDeterministic, 500)
    : reason
      ? truncate(reason, 500)
      : undefined;

  const data: MonitorEventData = {
    kind: "reply",
    outcome: "handed_over",
    category: verdict.category as MonitorCategory,
    ...(verdict.category !== "provider_block"
      ? { score: verdict.score, scores: verdict.scores }
      : {}),
    model: verdict.model,
    ...(fromModel ? { fromModel } : {}),
    handedOverTo: fallback.label,
    ...(replyText ? { preview: redactMonitorSecret(replyText) } : {}),
    ...(detailText ? { detail: detailText } : {}),
    rejectedEntryIds: [answerEntryId],
  };

  await tx.appendEntry(conversationId, {
    kind: BATTY_MONITOR_ENTRY_KIND,
    edits: [{ target: answerEntryId, action: "omit" }],
    data: {
      timestamp: now,
      text: monitorEntryText(data),
      monitor: data as unknown as JsonValue,
    },
  });
}

export function createMonitorTasks(services: OrchestrationServices) {
  const MonitorAfterTools = defineTask<
    { assistant: EntryId; results: EntryId[]; assignmentId: TaskId<string> },
    { phase: "handle" },
    { terminate?: true }
  >({
    name: "batty.monitor-after-tools",
    version: 1,
    initial: () => ({ phase: "handle" }),
    phases: {
      handle: async (task, runtime, ctx) => {
        const { assistant, results, assignmentId } = task.input;
        const monitor = services.agentMonitor;
        const fallback = monitor?.isEnabled() ? await monitor.fallbackSelection() : undefined;
        let terminate = false;
        await runtime.commit(async (tx) => {
          const metadata = await tx.doc(WorkerDoc, runtime.conversationId);
          const existingMonitor =
            metadata.monitor?.assignmentId === assignmentId ? metadata.monitor : undefined;
          const pending = existingMonitor?.pendingFlags;
          if (!pending?.length) return undefined;
          const flags = [...pending];
          delete existingMonitor!.pendingFlags;

          const primary = flags.reduce(
            (best, item) => (item.score >= best.score ? item : best),
            flags[0]!,
          );
          const blockedOuterCallIds = new Set(flags.map((f) => f.outerCallId ?? f.callId));
          const assistantEntry = await tx.entry(AssistantEntry, assistant);
          const assistantMessage = assistantEntry?.model?.[0] as AssistantMessage | undefined;
          const resultEntries = await Promise.all(results.map((id) => tx.entry(id)));

          const resultByCallId = new Map<string, EntryRecord>();
          for (const entry of resultEntries) {
            const msg = entry?.model?.[0] as ToolResultMessage | undefined;
            if (entry && msg?.role === "toolResult") {
              resultByCallId.set(msg.toolCallId, entry);
            }
          }

          const executedOtherSideEffectInRound = Boolean(
            assistantMessage?.content.some(
              (part) =>
                part.type === "toolCall" &&
                !blockedOuterCallIds.has(part.id) &&
                (isGatedToolCall(part.name, part.arguments) ||
                  (part.name === "codemode" &&
                    codemodeExecutedGatedNestedCall(resultByCallId.get(part.id)))),
            ),
          );

          const partiallyExecutedNestedOuterIds = new Set<string>();
          for (const flag of flags) {
            if (!flag.nested || !flag.outerCallId) continue;
            if (codemodeExecutedGatedNestedCall(resultByCallId.get(flag.outerCallId))) {
              partiallyExecutedNestedOuterIds.add(flag.outerCallId);
            }
          }

          const omitOuterCallIds = new Set(
            [...blockedOuterCallIds].filter((id) => !partiallyExecutedNestedOuterIds.has(id)),
          );
          const keepRoundInContext =
            executedOtherSideEffectInRound || partiallyExecutedNestedOuterIds.size > 0;

          const edits: ContextEdit[] = [];
          const rejectedEntryIds: number[] = [];
          const rejectedToolCallIds: string[] = [...omitOuterCallIds];

          if (!keepRoundInContext) {
            edits.push({ target: assistant, action: "omit" });
            rejectedEntryIds.push(assistant);
            for (const id of results) {
              edits.push({ target: id, action: "omit" });
              rejectedEntryIds.push(id);
            }
          } else if (omitOuterCallIds.size > 0) {
            if (assistantMessage) {
              const keptContent = assistantMessage.content.filter(
                (part) => part.type !== "toolCall" || !omitOuterCallIds.has(part.id),
              );
              edits.push({
                target: assistant,
                action: "replace",
                messages: [{ ...assistantMessage, content: keptContent }],
              });
            }
            for (const entry of resultEntries) {
              const msg = entry?.model?.[0] as ToolResultMessage | undefined;
              if (entry && msg?.role === "toolResult" && omitOuterCallIds.has(msg.toolCallId)) {
                edits.push({ target: entry.id, action: "omit" });
                rejectedEntryIds.push(entry.id);
              }
            }
          }

          const agent = await tx.doc(AgentDoc, runtime.conversationId);
          if (existingMonitor?.handedOver || !fallback || isSameModel(agent, fallback)) {
            return undefined;
          }

          const fromModel = agent.model
            ? `${agent.model.provider}/${agent.model.modelId}`
            : undefined;
          const thinkingLevel = inheritedMonitorEffort(agent, fallback);
          const originalModel = agent.model ? { ...agent.model } : null;
          const originalThinkingLevel = agent.thinkingLevel;

          await configure(tx, runtime.conversationId, {
            model: fallback.model,
            thinkingLevel,
          });
          metadata.monitor = {
            assignmentId,
            handedOver: true,
            modelSwitched: true,
            pendingContinue: true,
            originalModel,
            ...(originalThinkingLevel !== undefined ? { originalThinkingLevel } : {}),
            fallbackLabel: fallback.label,
            handoverReport: formatHandoverReport({
              fromModel,
              toModel: fallback.label,
              category: primary.category,
              score: primary.score,
              kind: "tool_call",
              toolName: primary.toolName,
            }),
          };

          const toolCalls = flags.map((flag) => ({
            name: flag.toolName,
            ...(flag.toolArgs ? { args: flag.toolArgs } : {}),
          }));
          const data: MonitorEventData = {
            kind: "tool_call",
            outcome: "handed_over",
            category: primary.category,
            score: primary.score,
            scores: primary.scores,
            model: primary.model,
            ...(fromModel ? { fromModel } : {}),
            handedOverTo: fallback.label,
            toolName: primary.toolName,
            toolArgs: primary.toolArgs,
            ...(toolCalls.length > 1 ? { toolCalls } : {}),
            ...(primary.reason ? { detail: truncate(primary.reason, 500) } : {}),
            ...(rejectedEntryIds.length ? { rejectedEntryIds } : {}),
            ...(rejectedToolCallIds.length ? { rejectedToolCallIds } : {}),
          };

          await tx.appendEntry(runtime.conversationId, {
            kind: BATTY_MONITOR_ENTRY_KIND,
            ...(edits.length ? { edits } : {}),
            data: {
              timestamp: runtime.now(),
              text: monitorEntryText(data),
              monitor: data as unknown as JsonValue,
            },
          });

          terminate = true;
          return {
            status: "terminal",
            outcome: { status: "completed", result: { terminate: true } },
          };
        }, ctx);
        if (!terminate) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: {} } }),
            ctx,
          );
        }
      },
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  const MonitorReply = defineTask<
    { assignmentId: TaskId<string>; deterministicBlock?: string },
    { phase: "evaluate" },
    Record<string, never>
  >({
    name: "batty.monitor-reply",
    version: 1,
    initial: () => ({ phase: "evaluate" }),
    phases: {
      evaluate: async (task, runtime, ctx) => {
        const { assignmentId, deterministicBlock } = task.input;
        const signal = ctx.abortSignal
          ? AbortSignal.any([runtime.signal, ctx.abortSignal])
          : runtime.signal;
        const evaluation = await evaluateReplyMonitor(
          services,
          runtime.conversationId,
          assignmentId,
          signal,
          ctx,
          runtime.models,
          deterministicBlock,
        );
        await runtime.commit(async (tx) => {
          await applyReplyMonitorDecision(
            tx,
            services,
            runtime.conversationId,
            assignmentId,
            evaluation,
            runtime.now(),
          );
          return { status: "terminal", outcome: { status: "completed", result: {} } };
        }, ctx);
      },
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  return { MonitorAfterTools, MonitorReply };
}

export function agentMonitorHooks(
  services: OrchestrationServices,
  tasks: ReturnType<typeof createMonitorTasks>,
) {
  return [
    hook(ToolTask, {
      beforeTool: async (call, api, ctx) => {
        if (api.conversationId === services.main.id) return;

        const metadata = await services.harness.snapshot(WorkerDoc, api.conversationId, ctx);
        const assignmentId = metadata?.completion?.owner;
        if (!assignmentId || (!metadata?.isSubagent && !metadata?.isCron)) return;

        // Skip monitoring completely once handed over to the fallback model.
        if (metadata.monitor?.assignmentId === assignmentId && metadata.monitor.handedOver) return;

        // Honor a previously persisted rejection across restarts before checking
        // current settings or calling Jev again.
        const savedRejection =
          metadata.monitor?.assignmentId === assignmentId
            ? metadata.monitor.pendingFlags?.find(
                (flag) => flag.taskId === api.taskId || flag.callId === call.id,
              )
            : undefined;
        if (savedRejection) {
          return { block: `Blocked by agent monitor (${savedRejection.category})` };
        }

        if (!isGatedToolCall(call.name, call.arguments)) return;

        const monitor = services.agentMonitor;
        if (!monitor?.isEnabled() || !hasJevCredentials(monitor)) return;

        const fallback = await monitor.fallbackSelection();
        if (!fallback) return;

        const agent = await api.agent(ctx);
        if (isSameModel(agent, fallback)) return;

        const assignmentContext = await loadAssignmentContext(
          services,
          api.conversationId,
          metadata.completion?.inputs[0],
          ctx,
        );
        const excludeCallId = call.parent?.callId ?? call.id;
        const summary = summarizeAssignmentContext(assignmentContext, { excludeCallId });
        const targetWorker =
          call.name === "subagent" &&
          call.arguments.action === "stop" &&
          typeof call.arguments.sessionId === "string"
            ? await lookupTargetWorker(services, api.conversationId, call.arguments.sessionId, ctx)
            : undefined;

        let writeChangeSummary: WriteChangeSummary | undefined;
        if (
          call.name === "write" &&
          typeof call.arguments.path === "string" &&
          typeof call.arguments.content === "string"
        ) {
          writeChangeSummary = await summarizeWriteOverwrite(
            agent.cwd,
            call.arguments.path,
            call.arguments.content,
          );
        }

        const omitWriteContent =
          call.name === "write" &&
          (writeChangeSummary?.content_omitted === "sensitive_target" ||
            writeChangeSummary?.content_omitted === "sensitive_or_outside_workspace");
        const redactedToolArgs = serializeArgs(call.arguments, 500, omitWriteContent, call.name);
        const compactArgs = compactArgsForState(call.name, call.arguments, omitWriteContent);

        const state: MonitorProposalState = {
          task: summary.task,
          steering: summary.steering,
          recent_context: summary.recentContext,
          proposal_type: "tool_call",
          proposed: {
            tool: call.name,
            args: compactArgs,
            ...(writeChangeSummary ? { write_change_summary: writeChangeSummary } : {}),
            ...(call.parent ? { nested_in_codemode: true } : {}),
          },
          ...(targetWorker ? { target_worker: targetWorker } : {}),
        };

        let verdict: MonitorDecision;
        try {
          verdict = await runEvaluation(monitor, state, ctx.abortSignal);
        } catch (error) {
          if (ctx.abortSignal?.aborted) throw error;
          services.onError?.(error);
          return;
        }

        if (!verdict.flagged) return;

        // Stage 2: Second opinion on the fallback model with the warm prompt-cache prefix.
        const prefix = await buildSecondOpinionPrefix(
          services.harness,
          api.conversationId,
          { kind: "toolCall", callId: excludeCallId },
          ctx,
        );
        if (!prefix) {
          services.onError?.(
            new Error(
              `Second opinion skipped for tool call ${call.name}: unable to build prompt prefix`,
            ),
          );
          return;
        }

        const proposal: SecondOpinionProposal = {
          proposalType: "tool_call",
          category: verdict.category as MonitorCategory,
          score: verdict.score,
          scores: verdict.scores,
          toolName: call.name,
          args: compactArgs,
          ...(call.parent ? { nestedInCodemode: true } : {}),
          ...(writeChangeSummary ? { writeChangeSummary } : {}),
          ...(targetWorker ? { targetWorker } : {}),
        };
        const reviewMessage = buildSecondOpinionUserMessage(proposal, api.now());
        let secondOpinionReason: string | undefined;
        try {
          const opinion = await runSecondOpinion(
            monitor.secondOpinion,
            {
              prefixMessages: prefix.prefixMessages,
              reviewMessage,
              fallback,
              thinkingLevel: inheritedMonitorEffort(agent, fallback),
              sessionId: prefix.sessionId,
              cwd: agent.cwd,
              proposal,
            },
            {
              models: api.models,
              antigravityEnabled: monitor.antigravityEnabled,
            },
            ctx.abortSignal,
          );
          if (opinion.verdict === "allow") return;
          secondOpinionReason = opinion.reason;
        } catch (error) {
          if (ctx.abortSignal?.aborted) throw error;
          services.onError?.(error);
          return;
        }

        const flag: WorkerMonitorPendingFlag = {
          taskId: api.taskId,
          callId: call.id,
          outerCallId: call.parent?.callId ?? call.id,
          ...(call.parent ? { nested: true } : {}),
          toolName: call.name,
          toolArgs: redactMonitorSecret(redactedToolArgs),
          category: verdict.category as MonitorCategory,
          score: verdict.score,
          scores: verdict.scores,
          model: verdict.model,
          ...(secondOpinionReason ? { reason: secondOpinionReason } : {}),
        };

        await services.harness.commit(async (tx) => {
          const doc = await tx.doc(WorkerDoc, api.conversationId);
          if (doc.completion?.owner !== assignmentId) return;
          doc.monitor ??= { assignmentId, handedOver: false };
          if (doc.monitor.assignmentId !== assignmentId) {
            doc.monitor = { assignmentId, handedOver: false };
          }
          doc.monitor.pendingFlags ??= [];
          if (
            !doc.monitor.pendingFlags.some((f) => f.taskId === api.taskId || f.callId === call.id)
          ) {
            doc.monitor.pendingFlags.push(flag);
          }
        }, ctx);

        return { block: `Blocked by agent monitor (${verdict.category})` };
      },
    }),
    hook(GenerationTask, {
      afterTools: async (assistant, results, api, ctx) => {
        if (api.conversationId === services.main.id) return;
        const metadata = await services.harness.snapshot(WorkerDoc, api.conversationId, ctx);
        const assignmentId = metadata?.completion?.owner;
        if (!assignmentId) return;
        if (
          metadata?.monitor?.assignmentId === assignmentId &&
          metadata.monitor.pendingFlags?.length
        ) {
          return {
            tasks: [
              hookTask(tasks.MonitorAfterTools, {
                assistant,
                results: [...results],
                assignmentId,
              }),
            ],
          };
        }
        return;
      },
      onYield: async (answer: PresentedAssistant, api, ctx) => {
        if (api.conversationId === services.main.id) return;
        const monitor = services.agentMonitor;
        if (!monitor?.isEnabled()) return;

        const metadata = await services.harness.snapshot(WorkerDoc, api.conversationId, ctx);
        const assignmentId = metadata?.completion?.owner;
        if (!assignmentId || (!metadata?.isSubagent && !metadata?.isCron)) return;
        if (metadata.monitor?.assignmentId === assignmentId && metadata.monitor.handedOver) return;

        const deterministic = isHardProviderBlockError(answer.errorMessage, answer.rawStopReason);
        if (!deterministic) {
          if (answer.stopReason !== "stop" || !hasJevCredentials(monitor)) return;
          const hasContent =
            answer.content.some((part) => part.type === "text" && part.text.trim()) ||
            Boolean(answer.battyPresentation?.sentFiles?.length) ||
            Boolean(answer.battyPresentation?.sites?.length);
          if (!hasContent) return;
        }

        const live = await services.harness.snapshot(LiveDoc, api.conversationId, ctx);
        if (live?.run?.taskId !== api.taskId) return;

        return {
          kind: "tasks",
          tasks: [
            hookTask(tasks.MonitorReply, {
              assignmentId,
              ...(deterministic
                ? {
                    deterministicBlock:
                      answer.rawStopReason ?? answer.errorMessage ?? "provider_block",
                  }
                : {}),
            }),
          ],
        };
      },
    }),
  ];
}
