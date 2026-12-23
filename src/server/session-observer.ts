import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ConversationView } from "@earendil-works/pi-durable";
import { Runtime } from "./runtime";
import { MemoryIndexDoc, type MemoryIndex } from "./memory-documents";
import { OrchestrationDoc } from "./orchestration-state";
import type { TranscriptImages } from "./transcript-images";
import type { ServerEvent } from "../shared/types";

/** Transport-neutral session projection. emit resolves when the consumer can accept more. */
export function observeSession(
  runtime: Runtime,
  conversationId: ConversationId | string,
  images: TranscriptImages,
  initialAfter: string | undefined,
  emit: (event: ServerEvent) => Promise<void>,
  signal: AbortSignal,
  onError: (error: unknown) => void,
) {
  let after = initialAfter;
  let view: ConversationView | undefined;
  let closed = false;
  let flushing = false;
  let dirty = true;
  let historyDirty = true;
  const isMain = Number(conversationId) === runtime.main.id;
  let orchestrationDirty = isMain;
  let cronDirty = isMain;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const readState = async (includeHistory: boolean) =>
    images.state(await runtime.state(String(conversationId), view, includeHistory, after));
  async function flush() {
    if (flushing || closed) return;
    flushing = true;
    try {
      while (dirty && !closed) {
        const includeHistory = historyDirty;
        dirty = false;
        historyDirty = false;
        if (orchestrationDirty) {
          const cron = cronDirty;
          orchestrationDirty = false;
          cronDirty = false;
          await emit({ type: "orchestration-changed", cron });
        }
        let state = await readState(includeHistory);
        if (includeHistory) {
          for (;;) {
            after = state.historyCursor ?? after;
            await emit({
              type: "reset",
              state,
              streamId: runtime.streamId,
              revision: state.revision,
            });
            if (closed || !state.hasMoreRecentMessages) break;
            state = await readState(true);
          }
        } else {
          const {
            messages: _messages,
            messagesDetailLevel: _detail,
            hasMoreMessages: _more,
            historyAfter: _after,
            historyCursor: _cursor,
            hasMoreRecentMessages: _recent,
            activeAssistant,
            activeTools,
            ...metadata
          } = state;
          await emit({
            type: "state",
            state: metadata,
            streamId: runtime.streamId,
            revision: state.revision,
          });
          await emit({
            type: "assistant",
            assistant: activeAssistant,
            streamId: runtime.streamId,
            revision: runtime.nextRevision(),
          });
          await emit({
            type: "tools",
            tools: activeTools,
            streamId: runtime.streamId,
            revision: runtime.nextRevision(),
          });
        }
      }
    } catch (error) {
      if (closed) return;
      onError(error);
      await emit({ type: "error", message: String(error) });
    } finally {
      flushing = false;
    }
  }
  function schedule(history: boolean) {
    if (closed) return;
    dirty = true;
    historyDirty ||= history;
    if (flushing || scheduled !== undefined) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      void flush();
    }, 0);
  }
  let closedTasksCount = isMain ? (runtime.memory.rewoundRanges?.()?.length ?? 0) : 0;
  let detachConversation = () => {};
  const commits = runtime.harness.observeCommits({
    advance(publication) {
      let changed = false;
      for (const change of publication.changes) {
        // Delivery tasks are owned by the parent, and orchestration is session-scoped.
        // Their commits can change worker stop availability without a worker entry.
        if (
          (change.type === "document" && change.record.kind === OrchestrationDoc.definition.kind) ||
          (change.type === "task" &&
            change.value.kind === "batty.delivery" &&
            (change.value.input as { workerId: string }).workerId === String(conversationId))
        )
          changed = true;
        if (
          isMain &&
          change.type === "document" &&
          change.conversationId === runtime.main.id &&
          change.record.kind === MemoryIndexDoc.definition.kind &&
          change.kind === "change"
        ) {
          const next = (change.value as MemoryIndex).closedTasks?.length ?? 0;
          if (next !== closedTasksCount) {
            closedTasksCount = next;
            changed = true;
          }
        }
        if (change.type === "document" && change.record.kind === OrchestrationDoc.definition.kind) {
          orchestrationDirty = true;
          cronDirty = isMain;
        }
      }
      if (changed) schedule(false);
    },
    end(end) {
      if (!closed && (end.kind === "failed" || end.kind === "listener_error")) onError(end.error);
    },
  });
  let remoteTasks = JSON.stringify(runtime.remotes.tasks(Number(conversationId)));
  const remoteChanged = () => {
    const next = JSON.stringify(runtime.remotes.tasks(Number(conversationId)));
    if (next === remoteTasks) return;
    remoteTasks = next;
    orchestrationDirty = true;
    schedule(false);
  };
  runtime.remotes.changes.on("tasks", remoteChanged);
  let memory = isMain ? JSON.stringify(runtime.memory.status()) : "";
  const memoryTimer = isMain
    ? setInterval(() => {
        const next = JSON.stringify(runtime.memory.status());
        if (next === memory) return;
        memory = next;
        schedule(false);
      }, 2000)
    : undefined;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(scheduled);
    clearInterval(memoryTimer);
    signal.removeEventListener("abort", close);
    commits.detach();
    detachConversation();
    runtime.remotes.changes.off("tasks", remoteChanged);
  }
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    close();
    return close;
  }
  // Observe memory, not just stored commits: deferred generation/tool progress must
  // reach the socket immediately. Entries remain loaded through runtime's paginated
  // history index, never from this observer's bounded transcript window.
  void runtime.harness
    .observeConversation(
      Number(conversationId) as ConversationId,
      {
        advance(call) {
          if (call.kind !== "value") return;
          const previousLast = view?.entries.at(-1)?.id;
          view = call.value;
          schedule(previousLast !== view.entries.at(-1)?.id);
        },
        end(end) {
          if (!closed && (end.kind === "failed" || end.kind === "listener_error"))
            onError(end.error);
        },
      },
      BACKGROUND_CONTEXT,
      { min: 1, max: 1 },
    )
    .then((observation) => {
      detachConversation = () => observation.detach();
      if (closed) {
        detachConversation();
        return;
      }
      view ??= observation.value;
      void flush();
    })
    .catch((error) => {
      if (!closed) onError(error);
    });
  return close;
}
