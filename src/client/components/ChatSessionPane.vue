<script setup lang="ts">
import { readAttachmentText } from "@/shared/message-attachments";
import LoadingIndicator from "@/client/components/LoadingIndicator.vue";
import { computed, ref, watch } from "vue";
import ChatHeader from "@/client/components/ChatHeader.vue";
import MessageComposer from "@/client/components/MessageComposer.vue";
import SessionTranscriptView from "@/client/components/SessionTranscriptView.vue";
import { getMain, listRunningSubagents, listRunningCronRuns } from "@/client/lib/api";
import { finishSubmission } from "@/client/lib/drafts-db";
import { applySessionResponse } from "@/client/lib/session-events";
import { promptSubmissionId, clearPromptRetry } from "@/client/lib/prompt-retry";
import { useAppStore } from "@/client/stores/app";
import { installationStorageKey } from "@/client/lib/installation-storage";
import {
  optimisticTranscriptMessages,
  reconcileOptimisticMessages,
  type OptimisticUserMessage,
  type PendingOptimisticMessage,
} from "@/client/lib/optimistic-messages";
import type { CronRunLog, QueuedPrompt, RunningSubagent } from "@/shared/types";

type ComposerHandle = InstanceType<typeof MessageComposer>;

const store = useAppStore();
const composer = ref<ComposerHandle | null>(null);
const promptError = ref<string>();
const subagents = ref<RunningSubagent[]>([]);
const cronRuns = ref<CronRunLog[]>([]);
const subagentError = ref<string>();
const pendingIdlePromptSessionIds = new Set<string>();
let promptRequestId = 0;
let optimisticMessageId = 0;
// In-flight submissions belong to this page only: interrupted uploads cannot
// be resumed from filenames. Accepted queue entries are rendered from session events.
localStorage.removeItem(installationStorageKey("optimistic-messages"));
const optimisticMessagesBySessionId = ref<Record<string, PendingOptimisticMessage[]>>({});
const activeOptimisticMessages = computed(() => {
  const session = store.activeSession;
  return session
    ? optimisticTranscriptMessages(
        optimisticMessagesBySessionId.value[session.sessionId] ?? [],
        session,
      )
    : [];
});
const isUnavailable = computed(() => store.connectionState !== "online");

watch(
  [() => store.activeSession?.sessionId, isUnavailable, () => store.orchestrationVersion],
  ([sessionId, offline], previous, onCleanup) => {
    if (sessionId !== previous?.[0] || offline) {
      subagents.value = [];
      cronRuns.value = [];
      subagentError.value = undefined;
    }
    if (!sessionId || offline) return;

    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });

    async function refresh(): Promise<void> {
      try {
        const [agents, runs] = await Promise.all([
          listRunningSubagents(sessionId!),
          listRunningCronRuns(),
        ]);
        if (cancelled) return;
        subagents.value = agents;
        cronRuns.value = runs;
        subagentError.value = undefined;
      } catch (error) {
        if (cancelled) return;
        if (error instanceof TypeError) {
          console.error("Failed to refresh subagent status", error);
          subagentError.value = undefined;
        } else {
          subagentError.value = error instanceof Error ? error.message : String(error);
        }
      }
    }

    void refresh();
  },
  { immediate: true },
);

function showPromptError(error: unknown, sessionId: string | undefined, requestId: number): void {
  if (requestId !== promptRequestId || store.activeSession?.sessionId !== sessionId) {
    return;
  }

  promptError.value = error instanceof Error ? error.message : String(error);
}

function addOptimisticMessage(
  sessionId: string,
  clientMessageId: string,
  text: string,
  files: File[],
): string {
  const existing = optimisticMessagesBySessionId.value[sessionId]?.find(
    (item) => item.clientMessageId === clientMessageId,
  );
  if (existing) return existing.message.id;
  const submittedText = readAttachmentText(text).text.trim();
  const submittedFileNames = files.map((file) => file.name);
  const attachmentLabel =
    submittedFileNames.length > 0 ? `Attached: ${submittedFileNames.join(", ")}` : "";
  const displayText = [submittedText, attachmentLabel].filter(Boolean).join("\n\n");
  const message: OptimisticUserMessage = {
    id: `optimistic-user-${Date.now()}-${++optimisticMessageId}`,
    role: "user",
    timestamp: Date.now(),
    clientMessageId,
    blocks: [{ type: "text", text: displayText }],
  };

  optimisticMessagesBySessionId.value = {
    ...optimisticMessagesBySessionId.value,
    [sessionId]: [
      ...(optimisticMessagesBySessionId.value[sessionId] ?? []),
      { message, clientMessageId, showInTranscript: !store.activeSession?.isStreaming },
    ],
  };
  return message.id;
}

function removeOptimisticMessage(sessionId: string, messageId: string): void {
  const remainingForSession = (optimisticMessagesBySessionId.value[sessionId] ?? []).filter(
    (pending) => pending.message.id !== messageId,
  );
  const next = { ...optimisticMessagesBySessionId.value };
  if (remainingForSession.length > 0) {
    next[sessionId] = remainingForSession;
  } else {
    delete next[sessionId];
  }
  optimisticMessagesBySessionId.value = next;
}

function reconcileOptimisticMessage(): void {
  const session = store.activeSession;
  if (!session) {
    return;
  }

  const pending = optimisticMessagesBySessionId.value[session.sessionId] ?? [];
  const remaining = reconcileOptimisticMessages(pending, session);
  if (remaining.length === pending.length) {
    return;
  }

  const next = { ...optimisticMessagesBySessionId.value };
  if (remaining.length > 0) {
    next[session.sessionId] = remaining;
  } else {
    delete next[session.sessionId];
  }
  optimisticMessagesBySessionId.value = next;
}

function wasPromptAccepted(sessionId: string, clientMessageId: string): boolean {
  const session = store.activeSession;
  return (
    session?.sessionId === sessionId &&
    [...session.messages, ...(session.queuedPrompts ?? [])].some(
      (message) => "clientMessageId" in message && message.clientMessageId === clientMessageId,
    )
  );
}

function setOptimisticDisposition(sessionId: string, optimisticId: string, started: boolean): void {
  const item = optimisticMessagesBySessionId.value[sessionId]?.find(
    (candidate) => candidate.message.id === optimisticId,
  );
  if (item) item.showInTranscript = started;
}

async function reconcileQueuedReceipt(sessionId: string, optimisticId: string): Promise<void> {
  // A tab can miss acceptance followed by remote cancellation. A queued
  // receipt lets a fresh authoritative snapshot resolve that entire lifecycle.
  if (
    !(optimisticMessagesBySessionId.value[sessionId] ?? []).some(
      (item) => item.message.id === optimisticId,
    )
  )
    return;
  const requestedStreamId = store.activeSession?.streamId;
  try {
    const snapshot = await getMain();
    if (store.activeSession?.sessionId !== sessionId) return;
    const previous = store.activeSession;
    const updated = applySessionResponse(previous, snapshot, requestedStreamId);
    if (updated === previous) return;
    store.activeSession = updated;
    const item = (optimisticMessagesBySessionId.value[sessionId] ?? []).find(
      (candidate) => candidate.message.id === optimisticId,
    );
    if (item && !wasPromptAccepted(sessionId, item.clientMessageId)) {
      removeOptimisticMessage(sessionId, optimisticId);
    }
  } catch (error) {
    // Submission succeeded; snapshot failure must not restore its draft.
    promptError.value = error instanceof Error ? error.message : String(error);
  }
}

async function submitPrompt(text: string, files: File[], retryId?: string): Promise<void> {
  // The server starts idle main runs and queues busy ones; never steer from compose.
  const mode = "prompt";
  const sessionId = store.activeSession?.sessionId;
  const editor = composer.value;
  if (!sessionId || !editor) return;
  const gateSessionId = store.activeSession?.isStreaming ? undefined : sessionId;
  if (gateSessionId && pendingIdlePromptSessionIds.has(gateSessionId)) {
    return;
  }

  const requestId = ++promptRequestId;
  promptError.value = undefined;
  const clientMessageId = retryId ?? promptSubmissionId(sessionId, mode, text, files);
  if (gateSessionId) pendingIdlePromptSessionIds.add(gateSessionId);
  try {
    let journal;
    try {
      journal = await editor.journalSubmission(sessionId, {
        text,
        files,
        retryId: clientMessageId,
      });
    } catch (error) {
      showPromptError(new Error(`Message not sent: ${String(error)}`), sessionId, requestId);
      return;
    }
    const { tab, draft } = journal;
    const optimisticId = !text.trimStart().startsWith("/")
      ? addOptimisticMessage(sessionId, clientMessageId, text, files)
      : undefined;
    let receipt;
    try {
      receipt = await store.submitPrompt(mode, text, files, clientMessageId);
    } catch (error) {
      if (!wasPromptAccepted(sessionId, clientMessageId)) {
        if (optimisticId) removeOptimisticMessage(sessionId, optimisticId);
        try {
          await editor.recoverSubmission(tab, sessionId, draft);
        } catch (recoveryError) {
          showPromptError(
            new Error(`Message kept for recovery: ${String(recoveryError)}`),
            sessionId,
            requestId,
          );
          return;
        }
        showPromptError(error, sessionId, requestId);
        return;
      }
    }
    try {
      await finishSubmission(tab, sessionId, draft, "accepted");
      clearPromptRetry(sessionId, clientMessageId);
    } catch (error) {
      showPromptError(
        new Error(`Message sent; could not clear its recovery copy: ${String(error)}`),
        sessionId,
        requestId,
      );
    }
    if (!receipt) return;
    // A started receipt can precede the session event carrying the transcript message.
    if (sessionId && optimisticId) {
      setOptimisticDisposition(sessionId, optimisticId, receipt.disposition === "started");
    }
    if (receipt.disposition === "queued" && optimisticId) {
      await reconcileQueuedReceipt(sessionId, optimisticId);
    }
  } finally {
    if (gateSessionId) {
      pendingIdlePromptSessionIds.delete(gateSessionId);
    }
  }
}

watch(
  [() => store.activeSession?.messages, () => store.activeSession?.queuedPrompts],
  reconcileOptimisticMessage,
  { immediate: true, flush: "sync" },
);
watch(
  () => store.activeSession?.sessionId,
  () => {
    promptRequestId += 1;
    promptError.value = undefined;
  },
);

async function runAction(action: () => Promise<unknown>): Promise<void> {
  promptError.value = undefined;
  try {
    await action();
  } catch (error) {
    promptError.value = error instanceof Error ? error.message : String(error);
  }
}

async function removeQueuedPrompt(prompt: QueuedPrompt): Promise<void> {
  await runAction(() => store.removeQueuedPrompt(prompt.kind, prompt.index));
}
</script>

<template>
  <main class="chat-session-pane">
    <ChatHeader />

    <div v-if="!store.activeSession" class="chat-loading">
      <p v-if="store.lastError" role="alert">{{ store.lastError }}</p>
      <LoadingIndicator :label="store.lastError ? undefined : 'Loading chat'" large />
    </div>
    <template v-else>
      <SessionTranscriptView
        :session="store.activeSession"
        :optimistic-messages="activeOptimisticMessages"
        :load-older-messages="() => store.loadOlderMessages()"
        :loading-older-messages="store.loadingOlderMessages"
        allow-new-topic
      />

      <MessageComposer
        ref="composer"
        :streaming="store.activeSession.isStreaming"
        :compacting="store.activeSession.isCompacting"
        :memory-pending="store.activeSession.memoryPreparation?.pending"
        :memory-error="store.activeSession.memoryPreparation?.error"
        :subagents="subagents"
        :cron-runs="cronRuns"
        :session-key="store.activeSession.sessionId"
        :drafts-enabled="Boolean(store.draftScope)"
        :offline="isUnavailable"
        :error="promptError ?? subagentError ?? store.lastError"
        :actions-disabled="isUnavailable"
        :queued-prompts="store.activeSession.queuedPrompts"
        @submit="submitPrompt"
        @stop="runAction(() => store.stopActiveSession())"
        @remove-queued-prompt="removeQueuedPrompt"
      />
    </template>
  </main>
</template>

<style scoped>
.chat-session-pane {
  width: 100%;
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  overflow: hidden;
  background: var(--color-bg-app);
}

.chat-loading,
.chat-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  padding: 2rem;
  text-align: center;
}

.chat-empty__icon {
  width: 3.5rem;
  height: 3.5rem;
  border-radius: 0.75rem;
  opacity: 0.6;
}

.chat-empty h3 {
  margin: 0;
  color: var(--color-text-strong);
}

.chat-empty p {
  margin: 0;
}
</style>
