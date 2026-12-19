<script setup lang="ts">
import { CircleAlert } from "@lucide/vue";
import LoadingIndicator from "@/client/components/LoadingIndicator.vue";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import FullPopover from "@/client/components/FullPopover.vue";
import ProviderUsageIndicator from "@/client/components/ProviderUsageIndicator.vue";
import { useAppStore } from "@/client/stores/app";
import StreamingStopControl from "@/client/components/StreamingStopControl.vue";
import SessionTranscriptView from "@/client/components/SessionTranscriptView.vue";
import TasksControl from "@/client/components/TasksControl.vue";
import {
  getSessionMessages,
  listRunningSubagents,
  stopSubagent,
  stopCronRun,
} from "@/client/lib/api";
import { applyServerEvent } from "@/client/lib/session-events";
import { sessionHistoryCursor } from "@/client/lib/session-stream";
import { RpcError } from "@/shared/rpc";
import { prependHistoryPage } from "@/client/lib/session-pagination";
import { createSessionConnection } from "@/client/lib/session-connection";
import { isConnectionError } from "@/client/lib/connection-errors";
import { RECENT_SESSION_MESSAGE_WINDOW } from "@/shared/session-history";
import type { CronRunLog, RunningSubagent, ServerEvent, SessionState } from "@/shared/types";

const props = withDefaults(
  defineProps<{
    popoverId: string;
    sessionId: string;
    headerTitle?: string;
    cronRun?: Pick<CronRunLog, "runId" | "status">;
  }>(),
  {
    headerTitle: "Subagent",
  },
);

const store = useAppStore();
const session = ref<SessionState | undefined>(undefined);
const loading = ref(false);
const subagents = ref<RunningSubagent[]>([]);
let taskRequest = 0;
const loadingOlderMessages = ref(false);
const stopping = ref(false);
const missing = ref(false);
const canStop = computed(
  () =>
    !missing.value &&
    (props.cronRun ? props.cronRun.status === "running" : session.value?.canStopSubagent),
);
const errorMessage = ref<string | undefined>(undefined);
const taskError = ref<string | undefined>(undefined);
const displayError = computed(
  () => errorMessage.value ?? taskError.value ?? session.value?.remote?.error,
);
const connectionState = ref<"online" | "connecting" | "offline">("connecting");
const displayedConnectionState = computed(() =>
  session.value?.remote?.connectionState === "offline" || session.value?.remote?.error
    ? "offline"
    : connectionState.value,
);
let connection: ReturnType<typeof createSessionConnection> | undefined;
let loadGeneration = 0;
let streamError: string | undefined;

function closePopover(): void {
  document.getElementById(props.popoverId)?.hidePopover();
}

function closeStream(): void {
  connection?.close();
  connection = undefined;
}

async function refreshTasks(): Promise<void> {
  const generation = loadGeneration;
  const request = ++taskRequest;
  try {
    const tasks = await listRunningSubagents(props.sessionId);
    if (generation === loadGeneration && request === taskRequest) {
      subagents.value = tasks;
      taskError.value = undefined;
    }
  } catch (error) {
    if (generation === loadGeneration && request === taskRequest)
      taskError.value = error instanceof Error ? error.message : String(error);
  }
}

function applyEvent(event: ServerEvent): void {
  if (event.type === "orchestration-changed") {
    void refreshTasks();
    return;
  }
  const nextSession = applyServerEvent(session.value, event);
  if (!nextSession) {
    return;
  }

  session.value = nextSession;
}

function openStream(): void {
  closeStream();
  connection = createSessionConnection({
    operation: "session.watch",
    input: () => ({
      sessionId: props.sessionId,
      after: session.value ? sessionHistoryCursor(session.value) : undefined,
    }),
    onConnecting: () => {
      connectionState.value = "connecting";
    },
    onError: (error) => {
      loading.value = false;
      connectionState.value = "offline";
      if (error !== undefined && !isConnectionError(error)) {
        handleSessionError(error);
        streamError = errorMessage.value;
      }
      return missing.value ? false : undefined;
    },
    onEvent: (event) => {
      applyEvent(event);
      if (event.type === "reset") {
        if (connectionState.value !== "online") void refreshTasks();
        loading.value = false;
        if (errorMessage.value === streamError) errorMessage.value = undefined;
        streamError = undefined;
        connectionState.value = "online";
      } else if (event.type === "error") {
        loading.value = false;
        errorMessage.value = event.message;
        streamError = event.message;
      }
    },
  });
  connection.open();
}

function handleSessionError(error: unknown): void {
  if (error instanceof RpcError && error.code === "NOT_FOUND") {
    closeStream();
    session.value = undefined;
    missing.value = true;
    errorMessage.value = undefined;
  } else {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  }
}

function ensureSessionLoaded(): void {
  loadGeneration += 1;
  loading.value = true;
  connectionState.value = "connecting";
  errorMessage.value = undefined;
  taskError.value = undefined;
  streamError = undefined;
  missing.value = false;
  subagents.value = [];
  void refreshTasks();
  // session.watch supplies the initial snapshot and owns reconnect from the first
  // request. A failed one-shot read must not strand the popover before recovery starts.
  openStream();
}

async function loadOlderMessages(): Promise<void> {
  const current = session.value;
  if (
    !current ||
    loadingOlderMessages.value ||
    !current.hasMoreMessages ||
    current.messages.length === 0
  ) {
    return;
  }

  const generation = loadGeneration;
  loadingOlderMessages.value = true;
  try {
    const before = current.messages[0]?.id;
    const page = await getSessionMessages(current, {
      ...(before ? { before } : {}),
      limit: RECENT_SESSION_MESSAGE_WINDOW,
    });
    const latest = session.value;
    if (generation === loadGeneration && latest)
      session.value = prependHistoryPage(latest, current, page);
  } catch (error) {
    if (generation === loadGeneration) handleSessionError(error);
  } finally {
    if (generation === loadGeneration) loadingOlderMessages.value = false;
  }
}

async function stop(): Promise<void> {
  if (!canStop.value || stopping.value || displayedConnectionState.value !== "online") return;
  const generation = loadGeneration;
  stopping.value = true;
  errorMessage.value = undefined;
  try {
    if (props.cronRun) await stopCronRun(props.cronRun.runId);
    else await stopSubagent(props.sessionId);
  } catch (error) {
    if (generation === loadGeneration) handleSessionError(error);
  } finally {
    stopping.value = false;
  }
}

function handlePopoverToggle(event: Event): void {
  const nextState = (event as Event & { newState?: "open" | "closed" }).newState;
  if (nextState === "open") {
    void nextTick(() =>
      document
        .getElementById(props.popoverId)
        ?.querySelector<HTMLElement>(".full-popover__close")
        ?.focus(),
    );
    void ensureSessionLoaded();
    return;
  }

  loadGeneration += 1;
  closeStream();
  loading.value = false;
  loadingOlderMessages.value = false;
  connectionState.value = "connecting";
}

watch(
  () => props.sessionId,
  () => {
    loadGeneration += 1;
    closeStream();
    session.value = undefined;
    subagents.value = [];
    missing.value = false;
    loading.value = false;
    loadingOlderMessages.value = false;
    errorMessage.value = undefined;
    if (document.getElementById(props.popoverId)?.matches(":popover-open"))
      void ensureSessionLoaded();
  },
);

onBeforeUnmount(() => {
  loadGeneration += 1;
  closeStream();
});
</script>

<template>
  <FullPopover
    class="subagent-session-popover"
    popover="manual"
    :popover-id="props.popoverId"
    :title="props.headerTitle"
    close-label="Close subagent transcript"
    @toggle="handlePopoverToggle"
    @keydown.esc.stop="closePopover"
  >
    <template #header-actions>
      <span
        v-if="displayError && session"
        class="subagent-session-popover__header-error"
        role="alert"
        :aria-label="displayError"
        :title="displayError"
      >
        <CircleAlert :size="17" />
      </span>
      <span v-if="session?.remote?.connectionState === 'offline'" role="status">
        Last known: {{ session.remote.status ?? "unknown" }}
      </span>
      <ProviderUsageIndicator
        v-if="!missing"
        :status="{
          contextTokens: session?.contextTokens,
          contextWindow: session?.contextWindow,
          contextPercent: session?.contextPercent,
          connectionState: displayedConnectionState,
        }"
        :model="session?.model"
        :update="store.providerUsage"
        :antigravity-enabled="store.settings.antigravityEnabled"
        :antigravity-usage="store.antigravityUsage"
      />
    </template>

    <div class="subagent-session-popover__body">
      <LoadingIndicator
        class="subagent-session-popover__empty"
        :label="loading && !session ? 'Loading session' : undefined"
      />

      <div v-if="!loading && missing" class="subagent-session-popover__empty" role="status">
        <span>This session is no longer available.</span>
      </div>

      <div
        v-else-if="!loading && errorMessage && !session"
        class="subagent-session-popover__empty subagent-session-popover__empty--error"
      >
        <CircleAlert :size="18" />
        <span>{{ errorMessage }}</span>
      </div>

      <div v-else-if="!loading && !session" class="subagent-session-popover__empty" role="status">
        <span>Offline — reconnecting…</span>
      </div>

      <SessionTranscriptView
        v-else-if="session"
        class="subagent-session-popover__transcript"
        :session="session"
        :load-older-messages="loadOlderMessages"
        :loading-older-messages="loadingOlderMessages"
        always-show-details
        :allow-session-popovers="true"
      />
    </div>
    <template #footer>
      <footer class="subagent-session-popover__footer">
        <div><TasksControl :subagents="subagents" :cron-runs="[]" /></div>
        <StreamingStopControl
          v-if="canStop"
          :label="props.cronRun ? 'Stop cron run' : 'Stop subagent'"
          :disabled="stopping || displayedConnectionState !== 'online'"
          @stop="stop"
        />
        <div />
      </footer>
    </template>
  </FullPopover>
</template>

<style scoped>
.subagent-session-popover__header-error {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.6rem;
  height: 1.6rem;
  color: var(--color-error);
}

.subagent-session-popover__body {
  display: grid;
  height: 100%;
  min-height: 0;
}

.subagent-session-popover__empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.55rem;
  padding: 1.25rem;
  color: var(--color-text-subtle);
}

.subagent-session-popover__empty--error {
  color: var(--color-error);
}

.subagent-session-popover__transcript {
  min-height: 0;
}

.subagent-session-popover__transcript :deep(.transcript) {
  padding-left: 1rem;
  padding-right: 1rem;
}

.subagent-session-popover__footer :deep(.composer-count-control__noun) {
  display: inline;
}

.subagent-session-popover__footer :deep(.composer-count-control__label) {
  font-size: 0.85rem;
}

.subagent-session-popover__footer {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content minmax(0, 1fr);
  align-items: center;
  min-height: 44px;
  padding: 0 calc(var(--safe-area-right) + 0.4rem) calc(var(--full-popover-safe-bottom) + 0.5rem)
    calc(var(--safe-area-left) + 0.4rem);
  background: var(--color-bg-instance);
  border-top: 1px solid var(--color-border-soft);
  box-shadow: 0 -0.35rem 0.75rem oklch(0.15 0.02 240 / 0.08);
}
</style>
