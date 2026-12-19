<script setup lang="ts">
import { computed, onUnmounted, ref, useId } from "vue";
import BasePopover from "@/client/components/BasePopover.vue";
import AntigravityUsageDetails from "./AntigravityUsageDetails.vue";
import UsageWindowRows from "./UsageWindowRows.vue";
import SessionHeaderStatus from "./SessionHeaderStatus.vue";
import { describeStatus, type HeaderStatus } from "@/client/lib/header-status";
import { usageWindowDisplay } from "@/client/lib/provider-usage";
import type { AntigravityUsage, ProviderUsageUpdate } from "@/shared/types";

const props = defineProps<{
  status?: HeaderStatus;
  model?: string;
  update?: ProviderUsageUpdate;
  antigravityEnabled?: boolean;
  antigravityUsage?: AntigravityUsage;
}>();
const activeModel = computed(() =>
  props.model?.startsWith(`${props.update?.provider}/`)
    ? props.model.slice(props.model.indexOf("/") + 1).toLowerCase()
    : undefined,
);
const update = computed(() =>
  activeModel.value || props.antigravityEnabled ? props.update : undefined,
);
const windows = computed(() => {
  const usage = update.value?.usage;
  return [...(usage?.windows ?? []), ...(usage?.modelWindows?.[activeModel.value ?? ""] ?? [])];
});
const error = computed(() => update.value?.error ?? "");
const now = ref(Date.now());
const rows = computed(() => windows.value.map((window) => usageWindowDisplay(window, now.value)));
const chartHeight = computed(() => Math.max(28, rows.value.length * 10 + 4));
const popoverId = `usage-${useId()}`;
const anchorName = `--${popoverId}`;
const hasUsage = computed(() => rows.value.length || error.value || props.antigravityEnabled);
const visible = computed(() => hasUsage.value || props.status);
const description = computed(() => props.status && describeStatus(props.status));
const label = computed(() =>
  !hasUsage.value ? "Session status" : error.value ? "Usage limits unavailable" : "Usage limits",
);
const clock = setInterval(() => {
  now.value = Date.now();
}, 15_000);
onUnmounted(() => clearInterval(clock));
</script>

<template>
  <button
    v-if="visible"
    type="button"
    :class="['usage', 'chrome-button', 'chrome-button--icon', { 'usage--error': error }]"
    :aria-label="label"
    :title="description && [label, description.connection, description.context].join(' · ')"
    :aria-description="description && [description.connection, description.context].join(' · ')"
    :popovertarget="popoverId"
    :style="{ 'anchor-name': anchorName }"
  >
    <SessionHeaderStatus v-if="status" v-bind="status" compact />
    <svg
      v-if="hasUsage && (rows.length || !error)"
      :viewBox="`0 0 28 ${chartHeight}`"
      aria-hidden="true"
    >
      <g v-if="!rows.length" class="usage__sketch">
        <rect x="3" y="5" width="22" height="4" rx="2" />
        <rect x="3" y="15" width="22" height="4" rx="2" />
      </g>
      <g
        v-for="(row, index) in rows"
        :key="row.id"
        :transform="`translate(3, ${(chartHeight - rows.length * 10 + 2) / 2 + index * 10})`"
      >
        <rect class="usage__track" width="22" height="4" rx="2" />
        <rect
          v-if="row.remaining !== undefined"
          class="usage__fill"
          :width="(22 * row.remaining) / 100"
          height="4"
          :rx="Math.min(2, (11 * row.remaining) / 100)"
        />
        <path
          v-if="row.pace !== undefined"
          class="usage__pointer"
          :transform="`translate(${22 * row.pace}, 5)`"
          d="M 0 0 L 2 3 L -2 3 Z"
        />
      </g>
    </svg>
    <span v-else-if="error" aria-hidden="true">!</span>
  </button>
  <BasePopover
    v-if="visible"
    :id="popoverId"
    class="usage-details"
    floating
    anchor-down
    align-viewport-right
    :style="{ 'position-anchor': anchorName }"
    :aria-label="label"
  >
    <section v-if="description" class="usage-details__section">
      <div class="usage-details__heading">Session · {{ description.connection }}</div>
      <span>{{ description.context }}</span>
    </section>
    <section v-if="rows.length || error" class="usage-details__section">
      <div class="usage-details__heading">OpenAI</div>
      <p v-if="error" class="usage-details__error">{{ error }}</p>
      <UsageWindowRows :rows="rows" />
    </section>
    <AntigravityUsageDetails v-if="antigravityEnabled" :usage="antigravityUsage" :now="now" />
  </BasePopover>
</template>

<style scoped>
.usage {
  position: relative;
  flex: none;
}
.usage > svg {
  flex: none;
  width: 24px;
  height: 24px;
}
.usage__sketch {
  fill: var(--color-text-subtle);
}
.usage__track {
  fill: var(--color-border-soft);
}
.usage__fill {
  fill: var(--color-success);
}
.usage__pointer {
  fill: var(--color-text-subtle);
}
.usage--error {
  color: var(--color-warning);
  font-size: 0.8rem;
}
:global(.usage-details) {
  display: none;
}
:global(.usage-details:popover-open) {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  width: min(18rem, calc(100vw - 1rem));
  margin: 0;
  padding: 0.75rem;
  font-size: 0.8rem;
  overflow-wrap: anywhere;
  overflow-y: auto;
}
.usage-details__section {
  display: grid;
  gap: 0.4rem;
}
.usage-details__section + * {
  border-top: 1px solid var(--color-border-soft);
  padding-top: 0.6rem;
}
.usage-details__heading {
  font-weight: 600;
}
.usage-details__error {
  margin: 0;
  color: var(--color-warning);
}
</style>
