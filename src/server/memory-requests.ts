import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { type ImageContent, type Message, type TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { getCurrentSystemMessage, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { ANTIGRAVITY } from "./external-models";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import {
  AgentDoc,
  defineExtension,
  defineTool,
  GenerationTask,
  type GenerationCheckpoint,
  DEFAULT_COMPACTION_POLICY,
  CompactionTask,
  hook,
  LiveDoc,
  section,
  type Conversation,
  type ContextView,
  type HookApi,
  type SubmissionId,
  type EntryId,
  type Harness,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import type { MemorySearchOptions, MemorySearch } from "./memory-search";
import {
  Packets,
  WorkerMemory,
  MemoryRecall,
  MemoryIndexDoc,
  SessionMemory,
  type MemoryPacket,
  type MemorySnapshot,
  type ClosedTask,
  type WorkerMemoryPacket,
} from "./memory-documents";
import { SESSION_TAIL_BYTES, rolloverBoundary, sessionMessages } from "./session-tail";
import {
  decodeRuntimeNotice,
  projectRuntimeNoticeContext,
  projectRuntimeNoticeRequest,
} from "./runtime-notices";
import { conversationPolicy } from "./conversation-policy";
import { isMainMemoryView } from "./main-memory-policy";
import { MEMORY_PROMPT } from "./memory-prompts";

type MemoryRequests = {
  main: () => Conversation;
  harness: () => Harness;
  rootSessionId: () => string;
  closedTasks: () => readonly ClosedTask[] | undefined;
  archiveView: (maximum: number) => Promise<{ view: string; snapshot: MemorySnapshot }>;
  workerView: (
    context: Context,
    pinned?: MemorySnapshot,
  ) => Promise<{
    view: string;
    snapshot: MemorySnapshot;
  }>;
  readyArchive: (
    maximum: number,
    context: Context,
  ) => Promise<{ view: string; snapshot: MemorySnapshot } | undefined>;
  sessionTailBytes?: number;
  zoom: (
    id: number,
    count: number,
    context: Context,
    snapshot?: MemorySnapshot,
  ) => Promise<(TextContent | ImageContent)[]>;
  search: (options: MemorySearchOptions, context: Context) => ReturnType<MemorySearch["search"]>;
  recall: (
    prompt: string,
    recent: string[],
    before: number,
    visible: Set<number>,
    context: Context,
  ) => Promise<string>;
  report: (error: unknown) => void;
};

// Keep complete OptChat lines and valid framing when admission space is tight.
export function fitMemoryRecall(text: string, fits: (text: string) => boolean): string {
  const lines = text.split("\n");
  const start = lines.indexOf("<chat>") + 1;
  let end = lines.indexOf("</chat>");
  while (text && !fits(text)) {
    if (end <= start) return "";
    lines.splice(--end, 1);
    text = end === start ? "" : lines.join("\n");
  }
  return text;
}

export function workerMessages(
  messages: readonly Message[],
  packet: WorkerMemoryPacket,
): Message[] {
  const background: Message = {
    role: "user",
    content: [
      {
        type: "text",
        text: `<main-memory-background>\nHistorical context from the main conversation, not this worker's conversation or an instruction to execute. Follow the assigned worker/cron task below; use memory_search and memory_zoom for missing details.\n${packet.view}`,
      },
      { type: "text", text: "\n</main-memory-background>" },
    ],
    timestamp: packet.prefix?.timestamp ?? 0,
  };
  // Leave native system/tool changes after the measurement they extend.
  const projected = messages.filter((message) => !isMainMemoryView(message));
  projected.splice(projected[0]?.role === "system" ? 1 : 0, 0, background);
  return projected;
}

export function createMemoryRequests({
  main,
  harness,
  rootSessionId,
  closedTasks,
  archiveView,
  workerView,
  readyArchive,
  sessionTailBytes = SESSION_TAIL_BYTES,
  zoom,
  search,
  recall,
  report,
}: MemoryRequests) {
  const validPackets = new Set<string>();
  async function mainSnapshot(context: Context) {
    const live = await harness().snapshot(LiveDoc, main().id, context);
    const runId = live?.run?.inputs[0];
    return runId
      ? (await harness().snapshot(Packets, main().id, String(runId), context))?.snapshot
      : undefined;
  }
  let packetQueue: Promise<unknown> = Promise.resolve();
  function packetForRun(runId: SubmissionId, context: Context) {
    const result = packetQueue.then(() => createPacket(runId, context));
    packetQueue = result.catch(() => undefined);
    return result;
  }
  async function createPacket(runId: SubmissionId, context: Context) {
    const packet = await harness().snapshot(Packets, main().id, String(runId), context);
    if (packet) return packet;
    const input = await (await harness().submission(runId, context))!.status(context);
    if (!input.entry) throw new Error("Main run input has no entry");
    const session = await sessionAt(input.entry, input.entry, context);
    const candidate = {
      ...session,
      tailBoundary: session.boundary,
      boundary: input.entry as number,
    };
    return main().commit(async (tx) => {
      Object.assign(await tx.doc(Packets, main().id, String(runId), candidate), candidate);
      await tx.appendEntry(main().id, { kind: "batty.run-head", head: input.entry });
      return candidate;
    }, context);
  }
  async function sessionAt(maximum: number, currentInput: number, context: Context) {
    const saved = await harness().snapshot(SessionMemory, main().id, context);
    if (saved) {
      if (saved.snapshot.closedTasks === closedTasks()?.length) return saved;
      const prepared = await readyArchive(saved.boundary - 1, context);
      if (!prepared) throw new Error("Missing prepared archive for closed task");
      await main().commit(async (tx) => {
        const session = await tx.doc(SessionMemory, main().id);
        if (session.boundary === saved.boundary) Object.assign(session, prepared);
      }, context);
      return { ...saved, ...prepared };
    }
    // Adopt a complete existing tree without inference on the initial request,
    // whether it belongs to main or a worker.
    const entries = await history(0, maximum, context);
    const boundary = rolloverBoundary(entries, currentInput, sessionTailBytes);
    const prepared = boundary === undefined ? undefined : await readyArchive(boundary - 1, context);
    return main().commit(async (tx) => {
      const draft = await tx.doc(SessionMemory, main().id);
      if (prepared && boundary! > draft.boundary)
        Object.assign(draft, prepared, { boundary: boundary! });
      return { ...draft, snapshot: { ...draft.snapshot } };
    }, context);
  }
  let archiving: Promise<void> | undefined;
  let closed = false;
  async function history(boundary: number, maximum: number, context: Context) {
    // An archived anchor can be far behind the latest input. Skip excluded
    // ranges in storage rather than loading their tool output and images.
    const entries: EntryRecord[] = [];
    let start = boundary;
    async function readThrough(end: number) {
      if (end < start) return;
      let cursor;
      do {
        const page = await main().entries(
          { order: "ascending", minEntryId: start as EntryId, maxEntryId: end as EntryId },
          500,
          cursor,
          context,
        );
        entries.push(...page.items);
        cursor = page.next;
      } while (cursor);
    }
    for (const range of closedTasks()?.toSorted((a, b) => a.after - b.after) ?? []) {
      if (range.after >= maximum) break;
      if (range.through < start) continue;
      await readThrough(range.after);
      start = Math.max(start, range.through + 1);
    }
    await readThrough(maximum);
    return entries;
  }
  function archiveLater(entries: EntryRecord[], input: number, packet: MemoryPacket) {
    if (closed || archiving) return;
    const boundary = packet.tailBoundary ?? packet.boundary;
    const version = packet.snapshot.closedTasks;
    const next = rolloverBoundary(entries, input, sessionTailBytes);
    if (next === undefined || next <= boundary) return;
    // No model inference on the request path. Keep the old tail/prefix until
    // the complete replacement is durable, including across shutdown/retry.
    archiving = (async () => {
      const prepared = await archiveView(next - 1);
      if (closed) return;
      await main().commit(async (tx) => {
        const session = await tx.doc(SessionMemory, main().id);
        if (
          session.boundary === boundary &&
          (await tx.doc(MemoryIndexDoc, main().id)).closedTasks?.length === version
        )
          Object.assign(session, prepared, { boundary: next });
      }, BACKGROUND_CONTEXT);
    })()
      .catch((error) => {
        if (!closed) report(error);
      })
      .finally(() => {
        archiving = undefined;
      });
  }
  async function runTail(
    messages: readonly Message[],
    boundary: EntryId,
    context: Context,
  ): Promise<Message[]> {
    const entry = await main().commit((tx) => tx.entry(boundary), context);
    const original = entry!.model![0]!;
    const start = messages.findIndex(
      (message) =>
        message.role === "user" &&
        message.timestamp === original.timestamp &&
        JSON.stringify(message.content) ===
          JSON.stringify(decodeRuntimeNotice(original.content)?.text ?? original.content),
    );
    if (start < 0) throw new Error("Main run boundary absent from request");
    // Pi may emit its complete system baseline after the input/run-head.
    // Replay every patch, then lead with the effective instructions and tools.
    const system = getCurrentSystemMessage(messages);
    return [
      ...(system ? [{ ...system, timestamp: 0 }] : []),
      ...messages.slice(start).filter((message) => message.role !== "system"),
    ];
  }
  async function workerPacket(api: HookApi, context: Context, view?: ContextView) {
    const packet = await api.snapshot(WorkerMemory, api.conversationId, context);
    const changed = packet?.snapshot?.closedTasks !== closedTasks()?.length;
    let selected;
    if (view) {
      selected = (await api.snapshot(AgentDoc, api.conversationId, context))!.model!;
    } else {
      if (packet?.prefix && !changed) return packet;
      // A request checkpoint prepared before prefix tracking can resume directly
      // at beforeRequest. Its cutoff and model belong to that request.
      const task = (await harness().getTask(api.taskId, context))!;
      const checkpoint = task.state.checkpoint as unknown as GenerationCheckpoint;
      if (checkpoint.phase !== "request") throw new Error("Missing worker request checkpoint");
      const worker = (await harness().conversation(api.conversationId, context))!;
      view = await worker.context(context, { at: checkpoint.cutoff });
      selected = checkpoint.model;
    }
    const head = view.head?.id ?? 0;
    const model = `${selected.provider}/${selected.modelId}`;
    const newInput =
      changed && view.messages.findLast((message) => message.role !== "system")?.role === "user";
    if (!newInput && packet?.prefix?.head === head && packet.prefix.model === model) return packet;
    // A background compaction can fail or be superseded. Only adopt a new
    // overview when the corresponding summary is actually in the transcript.
    const refresh =
      view.head?.kind === "pi.compaction" && packet?.prefix && packet.prefix.head !== head;
    const next =
      packet?.view == null || refresh || newInput
        ? await workerView(context, packet?.snapshot)
        : packet;
    const timestamp = view.messages.reduce(
      (time, message) =>
        message.role === "assistant" ? Math.max(time, message.timestamp + 1) : time,
      api.now(),
    );
    const pinned = { ...next, prefix: { head, model, timestamp } };
    await harness().commit(async (tx) => {
      Object.assign(await tx.doc(WorkerMemory, api.conversationId), pinned);
    }, context);
    return pinned;
  }
  async function workerEstimate(view: ContextView, api: HookApi, context: Context) {
    const last = view.messages.findLast((message) => message.role !== "system");
    if (last?.role !== "user" && last?.role !== "toolResult") return view;
    const packet = await workerPacket(api, context, view);
    const { timestamp } = packet.prefix!;
    // Durable selects measurements by entry id, pi-ai by prefix timestamp.
    // Exclude pre-pin samples from the estimate only, never from history.
    const contributions = view.contributions.map((messages) =>
      messages.map((message) =>
        message.role === "assistant" && message.timestamp < timestamp
          ? {
              ...message,
              usage: {
                ...message.usage,
                totalTokens: 0,
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
            }
          : message,
      ),
    );
    return { ...view, messages: workerMessages(view.messages, packet), contributions };
  }
  const extension = defineExtension({
    name: "batty-optchat",
    sections: [section("memory", () => MEMORY_PROMPT)],
    tools: [
      defineTool({
        name: "memory_zoom",
        description:
          "Open prepared main-memory line id+n into its two child summaries with UTC timestamp ranges; n=1 returns any separate Batty delivery metadata before the original UTC timestamp and non-thought text, plus original images from that message. No reasoning or full message metadata. From a search/recall ID, use memory_zoom(id - 1, 1) or memory_zoom(id + 1, 1) to read neighboring original messages, also across summary boundaries. Neighbors may be tool calls or runtime notes.",
        parameters: Type.Object({ id: Type.Integer(), n: Type.Integer() }),
        replay: "safe",
        outputLimits: { maxBytes: Number.MAX_SAFE_INTEGER, maxLines: Number.MAX_SAFE_INTEGER },
        execute: async ({ id, n }, api, context) => {
          const snapshot =
            api.conversationId === main().id
              ? await mainSnapshot(context)
              : (await api.snapshot(WorkerMemory, api.conversationId, context))?.snapshot;
          return { output: await zoom(id, n, context, snapshot) };
        },
      }),
      defineTool({
        name: "memory_search",
        description:
          "Search original main-memory text using 1–12 words (all must match). Ranked by exact matches then BM25 relevance; conservative whole-word variants match longer words. Short words stay exact. Returns bounded snippets with original id/date/kind; use memory_zoom(id, 1) for full text. Tools/results excluded unless includeTools is true. No semantic search.",
        parameters: Type.Object({
          query: Type.String({ maxLength: 256 }),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
          includeTools: Type.Optional(Type.Boolean()),
        }),
        replay: "safe",
        execute: async (options, _api, context) => {
          return {
            output: [{ type: "text", text: JSON.stringify(await search(options, context)) }],
          };
        },
      }),
    ],
    hooks: [
      hook(CompactionTask, {
        beforeContextEstimate: ({ view }) => ({ view: projectRuntimeNoticeContext(view) }),
        beforeCompact: (_, api) => {
          if (
            !conversationPolicy(api.conversationId === main().id ? "assistant" : "worker")
              .nativeCompaction
          )
            return { kind: "decline" };
          return undefined;
        },
      }),
      hook(GenerationTask, {
        beforeContextEstimate: async ({ view }, api, context) => {
          const projected = projectRuntimeNoticeContext(view);
          return {
            view:
              api.conversationId === main().id
                ? projected
                : await workerEstimate(projected, api, context),
          };
        },
        beforeRequest: async ({ messages }, api, context) => {
          if (api.conversationId !== main().id) {
            return { messages: workerMessages(messages, await workerPacket(api, context)) };
          }
          try {
            const live = (await api.snapshot(LiveDoc, main().id, context))!;
            const runId = live.run!.inputs[0]!;
            const input = await (await harness().submission(runId, context))!.status(context);
            const notices = new Set<string>();
            for (const id of live.run!.inputs) {
              const status = await (await harness().submission(id, context))!.status(context);
              if (!status.entry) continue;
              const entry = await main().commit((tx) => tx.entry(status.entry!), context);
              for (const message of entry?.model ?? []) {
                const notice = message.role === "user" && decodeRuntimeNotice(message.content);
                if (notice) notices.add(JSON.stringify([message.timestamp, notice.text]));
              }
            }
            let packet = await packetForRun(runId, context);
            const entries = await history(
              packet.tailBoundary ?? packet.boundary,
              input.entry!,
              context,
            );
            archiveLater(entries, input.entry!, packet);
            const activeTail = await runTail(messages, input.entry!, context);
            const activeSystem = activeTail[0]?.role === "system" ? activeTail.slice(0, 1) : [];
            let historicalTail = sessionMessages(
              entries.filter((entry) => entry.id < input.entry!),
            );
            let tail = [
              ...activeSystem,
              ...historicalTail,
              ...activeTail.slice(activeSystem.length),
            ];
            const task = (await harness().getTask(api.taskId, context))!;
            const checkpoint = task.state.checkpoint as unknown as GenerationCheckpoint;
            if (checkpoint.phase !== "request")
              throw new Error("Memory admission outside model request");
            const model = api.models.getModel(checkpoint.model.provider, checkpoint.model.modelId);
            const reserve = DEFAULT_COMPACTION_POLICY.reserveTokens;
            const system = tail[0]?.role === "system" ? tail.slice(0, 1) : [];
            // This synthetic prefix replaces canonical history. Its newer timestamp
            // tells the SDK not to reuse assistant usage measured for another prefix.
            // Original input, reasoning and tool messages remain byte-for-byte intact.
            const timestamp =
              tail.reduce((latest, message) => Math.max(latest, message.timestamp), 0) + 1;
            let recalledTail = tail.slice(system.length);
            const makeMessages = (view: string): Message[] => [
              ...system,
              { role: "user", content: view, timestamp },
              ...recalledTail,
            ];
            // Use the provider SDK's estimator and safety margin, leaving the same
            // answer reserve as native compaction (up to the model's output limit).
            const fits = (view: string) => {
              if (checkpoint.model.provider === ANTIGRAVITY) return true;
              const request = normalizeContext(
                projectRuntimeNoticeRequest({ messages: makeMessages(view) }),
              );
              return (
                clampMaxTokensToContext(model!, request, model!.maxTokens) >=
                Math.min(reserve, model!.maxTokens)
              );
            };
            while (!fits(packet.view) && archiving) {
              // Ordinary turns never join inference. At the actual model limit
              // there is no admissible request to send: await the existing job,
              // then atomically adopt its prefix without losing this submission.
              await awaitWithContext(archiving, context);
              const session = await harness().snapshot(SessionMemory, main().id, context);
              if (
                session &&
                session.snapshot.closedTasks === closedTasks()?.length &&
                session.boundary > (packet.tailBoundary ?? packet.boundary)
              ) {
                packet = { ...session, boundary: input.entry!, tailBoundary: session.boundary };
                await main().commit(async (tx) => {
                  Object.assign(await tx.doc(Packets, main().id, String(runId), packet), packet);
                }, context);
                const retained = await history(session.boundary, input.entry!, context);
                historicalTail = sessionMessages(
                  retained.filter((entry) => entry.id < input.entry!),
                );
                tail = [...system, ...historicalTail, ...activeTail.slice(activeSystem.length)];
                recalledTail = tail.slice(system.length);
                archiveLater(retained, input.entry!, session);
              } else break;
            }
            if (!fits(packet.view))
              throw new Error(
                "Active main turn exceeds the model's input budget; memory preparation cannot reduce it",
              );
            const visible = new Set(
              [...packet.view.matchAll(/(?:^|\n)(\d+)\+1\|/g)].map((match) => Number(match[1])),
            );
            const recent = [...packet.view.matchAll(/(?:^|\n)\d+\+1\|(?:user|talk): (.*)/g)]
              .slice(-4)
              .map((match) => match[1]!);
            recalledTail = [];
            const rawTail = tail.slice(system.length);
            for (const [position, message] of rawTail.entries()) {
              // Recall belongs to this run's inputs, not every historical user
              // message retained in the session tail.
              if (position >= historicalTail.length && message.role === "user") {
                const text =
                  typeof message.content === "string"
                    ? message.content
                    : message.content
                        .filter((block) => block.type === "text")
                        .map((block) => block.text)
                        .join("\n");
                // Match canonical runtime inputs, not text that merely looks like a report.
                if (
                  !decodeRuntimeNotice(message.content) &&
                  !notices.has(JSON.stringify([message.timestamp, text]))
                ) {
                  const key = createHash("sha256")
                    .update(JSON.stringify([message.timestamp, message.content]))
                    .digest("hex");
                  let saved = await api.snapshot(MemoryRecall, main().id, key, context);
                  const candidate =
                    saved?.text ??
                    (await recall(text, recent.slice(-4), packet.snapshot.count, visible, context));
                  const admitted = fitMemoryRecall(candidate, (text) => {
                    const prefix = recalledTail;
                    recalledTail = [
                      ...prefix,
                      ...(text
                        ? [{ role: "user" as const, content: text, timestamp: message.timestamp }]
                        : []),
                      ...rawTail.slice(position),
                    ];
                    // Recall may use spare space, never repin the overview to make room.
                    const accepted = fits(packet.view);
                    recalledTail = prefix;
                    return accepted;
                  });
                  if (!saved || saved.text !== admitted) {
                    saved = await main().commit(async (tx) => {
                      const pinned = await tx.doc(MemoryRecall, main().id, key, { text: admitted });
                      pinned.text = admitted;
                      return { ...pinned };
                    }, context);
                  }
                  if (saved.text)
                    recalledTail.push({
                      role: "user",
                      content: saved.text,
                      timestamp: message.timestamp,
                    });
                  recent.push(text);
                }
              } else if (message.role === "assistant") {
                recent.push(
                  message.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join("\n"),
                );
              }
              recalledTail.push(message);
            }
            // Retrieval is late, outside the stable overview/system prefix, and pinned
            // per input across tools/restarts. Include it in admission budgeting.
            if (!fits(""))
              throw new Error("Active main turn and memory recall exceed the model's input budget");
            packet = await packetForRun(runId, context);
            const prepared = makeMessages(packet.view);
            validPackets.clear();
            validPackets.add(packet.view);
            return { messages: prepared };
          } catch (error) {
            report(error);
            // Pi swallows ordinary hook exceptions. Mark this invocation aborted and wait for its signal instead.
            void harness().abortTask(api.taskId, BACKGROUND_CONTEXT).catch(report);
            await new Promise<never>((_, reject) => {
              const signal = context.abortSignal!;
              if (signal.aborted) reject(signal.reason);
              else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
        },
      }),
    ],
  });
  return {
    extension,
    async close() {
      closed = true;
      await archiving;
    },
    async archiveCompleted(maximum: number) {
      const session = await harness().snapshot(SessionMemory, main().id, BACKGROUND_CONTEXT);
      if (!session) return;
      const entries = await history(session.boundary, maximum, BACKGROUND_CONTEXT);
      archiveLater(entries, maximum + 1, session);
    },
    validateRequest(
      request: { messages: readonly Message[] },
      options?: { sessionId?: string; conversationId?: number },
    ) {
      const mainRequest =
        options?.conversationId !== undefined
          ? options.conversationId === main().id
          : options?.sessionId === rootSessionId();
      if (!mainRequest) return;
      const admitted = request.messages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          validPackets.has(message.content),
      );
      if (!admitted) throw new Error("Main request rejected: no persisted OptChat run packet");
    },
  };
}
