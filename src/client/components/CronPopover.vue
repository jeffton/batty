<script setup lang="ts">
import LoadingIndicator from "@/client/components/LoadingIndicator.vue";
import { PanelRightOpen } from "@lucide/vue";
import { onBeforeUnmount, ref, watch } from "vue";
import FullPopover from "./FullPopover.vue";
import PopoverTabs from "./PopoverTabs.vue";
import SubagentSessionPopover from "./SubagentSessionPopover.vue";
import { listWorkspaceCronJobs, listWorkspaceCronRunLogs } from "@/client/lib/api";
import { useAppStore } from "@/client/stores/app";
import type { CronJob, CronRunLog } from "@/shared/types";

const props = defineProps<{ popoverId: string }>();
const store = useAppStore();
const tabs = ["cron", "logs"] as const;
type Tab = (typeof tabs)[number];
const activeTab = ref<string>("cron");
const jobs = ref<CronJob[]>([]);
const logs = ref<CronRunLog[]>([]);
const error = ref("");
const loading = ref(false);
const open = ref(false);
let generation = 0;

function tabId(tab: Tab) {
  return `${props.popoverId}-${tab}-tab`;
}
function panelId(tab: Tab) {
  return `${props.popoverId}-${tab}-panel`;
}
function sessionPopoverId(runId: string) {
  return `${props.popoverId}-cron-${runId}`;
}
function workspaceLabel(id: string) {
  return store.workspaces.find((workspace) => workspace.id === id)?.label ?? id;
}
function formatTimestamp(timestamp: number) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(timestamp);
}
function statusLabel(status: CronRunLog["status"]) {
  return status === "running" ? "Running" : status === "success" ? "Completed" : "Failed";
}
async function refresh() {
  const request = ++generation;
  const tab = activeTab.value;
  loading.value = true;
  try {
    if (tab === "cron") {
      const data = await Promise.all(
        store.workspaces.map((workspace) => listWorkspaceCronJobs(workspace.id)),
      );
      if (request !== generation) return;
      jobs.value = data.flat();
    } else {
      const data = await Promise.all(
        store.workspaces.map((workspace) => listWorkspaceCronRunLogs(workspace.id)),
      );
      if (request !== generation) return;
      logs.value = data.flat().sort((a, b) => b.startedAtMs - a.startedAtMs);
    }
    error.value = "";
  } catch (cause) {
    if (request === generation)
      error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === generation) {
      loading.value = false;
    }
  }
}
function toggle(event: Event) {
  open.value = (event as ToggleEvent).newState === "open";
}
watch(
  [open, activeTab, () => store.cronVersion, () => store.connectionState, () => store.workspaces],
  () => {
    generation++;
    loading.value = false;
    if (open.value && store.connectionState === "online") void refresh();
  },
);
onBeforeUnmount(() => {
  generation++;
});
</script>

<template>
  <FullPopover
    class="cron-popover"
    :popover-id="props.popoverId"
    title="Cron"
    subtitle="Cron jobs and logs across all workspaces"
    close-label="Close cron popover"
    defer-body
    @toggle="toggle"
  >
    <template #header-content>
      <PopoverTabs v-model="activeTab" :id-prefix="props.popoverId" label="Cron views" :tabs="tabs">
        <template #default="{ tab }">
          {{ tab === "cron" ? "Cron" : "Logs" }}
          <span
            v-if="tab === 'logs' && logs.some((run) => run.status === 'running')"
            class="cron-popover__live-dot"
          />
        </template>
      </PopoverTabs>
    </template>
    <div class="cron-popover__body">
      <p v-if="error" role="alert" class="cron-popover__error">{{ error }}</p>
      <LoadingIndicator
        class="cron-popover__empty"
        :label="loading && !jobs.length && !logs.length ? 'Loading schedules' : undefined"
      />
      <div
        v-for="tab in tabs"
        v-show="activeTab === tab"
        :id="panelId(tab)"
        :key="tab"
        class="cron-popover__pane"
        role="tabpanel"
        :aria-labelledby="tabId(tab)"
        tabindex="0"
      >
        <template v-if="tab === 'cron'">
          <article v-for="job in jobs" :key="job.id" class="cron-popover__run">
            <div class="cron-popover__run-content">
              <div class="cron-popover__run-heading">
                <span class="cron-popover__status">{{ job.enabled ? "Enabled" : "Paused" }}</span>
                <strong>{{ job.scheduleLabel }}</strong>
              </div>
              <div class="cron-popover__run-prompt">{{ job.title }}</div>
              <div class="cron-popover__run-details">
                <span>{{ workspaceLabel(job.workspaceId) }}</span>
                <span
                  >{{ job.model
                  }}<template v-if="job.thinkingLevel"> · {{ job.thinkingLevel }}</template></span
                >
                <span
                  :title="
                    job.delivery === 'direct'
                      ? 'Shows the result unchanged to you; the assistant receives it as context.'
                      : 'Sends the result to the assistant to handle and deliver to you.'
                  "
                  >Delivery:
                  {{ job.delivery === "direct" ? "Direct to you" : "Via assistant" }}</span
                >
                <span v-if="job.state.nextRunAtMs"
                  >Next: {{ formatTimestamp(job.state.nextRunAtMs) }}</span
                >
              </div>
            </div>
          </article>
          <div v-if="!loading && !jobs.length" class="cron-popover__empty">
            No scheduled cron jobs.
          </div>
        </template>
        <template v-else>
          <template v-for="run in logs" :key="run.runId">
            <component
              :is="run.sessionId ? 'button' : 'article'"
              class="cron-popover__run"
              :type="run.sessionId ? 'button' : undefined"
              :popovertarget="run.sessionId ? sessionPopoverId(run.runId) : undefined"
              :aria-label="run.sessionId ? `Open cron run session: ${run.title}` : undefined"
            >
              <span class="cron-popover__run-content">
                <span class="cron-popover__run-heading">
                  <span class="cron-popover__status">{{ statusLabel(run.status) }}</span>
                  <strong>{{ run.scheduleLabel }}</strong>
                </span>
                <span class="cron-popover__run-prompt">{{ run.title }}</span>
                <span class="cron-popover__run-details">
                  <span>{{ workspaceLabel(run.workspaceId) }}</span>
                  <span>{{ formatTimestamp(run.startedAtMs) }}</span>
                  <span v-if="run.durationMs != null"
                    >{{ Math.round(run.durationMs / 1000) }} sec</span
                  >
                </span>
                <span v-if="run.error" class="cron-popover__error">{{ run.error }}</span>
              </span>
              <PanelRightOpen
                v-if="run.sessionId"
                class="cron-popover__open"
                :size="16"
                aria-hidden="true"
              />
            </component>
            <SubagentSessionPopover
              v-if="run.sessionId"
              :popover-id="sessionPopoverId(run.runId)"
              :session-id="run.sessionId"
              :cron-run="run"
              header-title="Cron run"
            />
          </template>
          <div v-if="!loading && !logs.length" class="cron-popover__empty">
            No cron runs have been logged yet.
          </div>
        </template>
      </div>
    </div>
  </FullPopover>
</template>

<style scoped>
.cron-popover__body {
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  background: var(--color-bg-app);
}
.cron-popover__live-dot {
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 50%;
  background: var(--color-success);
}
.cron-popover__pane {
  min-height: 0;
  flex: 1;
  padding-bottom: var(--full-popover-safe-bottom);
  scroll-padding-bottom: var(--full-popover-safe-bottom);
  overflow-y: auto;
}
.cron-popover__run {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  min-height: 44px;
  height: auto;
  width: 100%;
  padding: 0.75rem 1rem;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-weight: 400;
  text-align: left;
}
button.cron-popover__run {
  cursor: pointer;
}
button.cron-popover__run:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
}
@media (hover: hover) {
  button.cron-popover__run:hover {
    background: var(--color-bg-elevated-soft);
  }
}
.cron-popover__run ~ .cron-popover__run {
  border-top: 1px solid var(--color-border-soft);
}
.cron-popover__run-content {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.25rem;
}
.cron-popover__run-heading {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  font-size: 0.84rem;
}
.cron-popover__run-heading strong {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}
.cron-popover__run-prompt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cron-popover__status {
  flex: 0 0 auto;
  color: var(--color-text-subtle);
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.cron-popover__run-prompt {
  font-size: 0.84rem;
}
.cron-popover__run-details {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 0.75rem;
  color: var(--color-text-subtle);
  font-size: 0.74rem;
  overflow-wrap: anywhere;
}
.cron-popover__open {
  flex: 0 0 auto;
  color: var(--color-text);
}
.cron-popover__empty {
  display: flex;
  min-height: 10rem;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  color: var(--color-text-subtle);
  font-size: 0.85rem;
  text-align: center;
}
.cron-popover__error {
  margin: 0;
  padding: 0.5rem 1rem;
  color: var(--color-error);
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}
</style>
