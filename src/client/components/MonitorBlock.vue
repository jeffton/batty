<script setup lang="ts">
import { ChevronRight, ShieldAlert } from "@lucide/vue";
import { computed } from "vue";
import type { MonitorEventData } from "@/shared/types";

const props = defineProps<{
  text: string;
  event: MonitorEventData;
}>();

const categoryLabel = computed(() => props.event.category.replaceAll("_", " "));

const scorePercent = computed(() =>
  typeof props.event.score === "number" ? `${Math.round(props.event.score * 100)}%` : undefined,
);

const scoreEntries = computed(() =>
  Object.entries(props.event.scores ?? {})
    .filter(([, value]) => typeof value === "number")
    .sort(([, a], [, b]) => b - a)
    .map(([key, value]) => `${key}: ${Math.round(value * 100)}%`),
);

const toolCallSummary = computed(() => {
  if (!props.event.toolName) return undefined;
  return props.event.toolArgs
    ? `${props.event.toolName}(${props.event.toolArgs})`
    : props.event.toolName;
});
</script>

<template>
  <details
    class="monitor-block"
    :class="{ 'monitor-block--failed': props.event.outcome === 'failed' }"
  >
    <summary class="monitor-block__summary">
      <ChevronRight class="monitor-block__chevron" :size="14" aria-hidden="true" />
      <ShieldAlert class="monitor-block__icon" :size="14" aria-hidden="true" />
      <span class="monitor-block__label">{{ props.text }}</span>
    </summary>
    <div class="monitor-block__details">
      <div class="monitor-block__meta">
        <span class="monitor-block__category">{{ categoryLabel }}</span>
        <span v-if="scorePercent" class="monitor-block__score">{{ scorePercent }}</span>
        <span v-if="props.event.model" class="monitor-block__model">{{ props.event.model }}</span>
      </div>
      <div v-if="scoreEntries.length" class="monitor-block__scores">
        {{ scoreEntries.join(" · ") }}
      </div>
      <div v-if="props.event.detail" class="monitor-block__preview">
        {{ props.event.detail }}
      </div>
      <pre v-if="toolCallSummary" class="monitor-block__code">{{ toolCallSummary }}</pre>
      <div v-else-if="props.event.preview" class="monitor-block__preview">
        {{ props.event.preview }}
      </div>
    </div>
  </details>
</template>

<style scoped>
.monitor-block {
  border: 1px dashed var(--color-border-soft);
  border-radius: 0.6rem;
  background: color-mix(in oklch, var(--color-bg-panel) 55%, transparent);
  color: var(--color-text-muted);
  font-size: 0.84rem;
}

.monitor-block--failed {
  border-color: color-mix(in oklch, var(--color-error) 55%, var(--color-border-soft));
}

.monitor-block__summary {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.45rem 0.7rem;
  cursor: pointer;
  list-style: none;
  user-select: none;
}

.monitor-block__summary::-webkit-details-marker {
  display: none;
}

.monitor-block__chevron {
  flex: none;
  transition: transform 0.14s ease;
}

.monitor-block[open] .monitor-block__chevron {
  transform: rotate(90deg);
}

.monitor-block__icon {
  flex: none;
  opacity: 0.75;
}

.monitor-block--failed .monitor-block__icon,
.monitor-block--failed .monitor-block__label {
  color: var(--color-error);
}

.monitor-block__label {
  min-width: 0;
  overflow-wrap: anywhere;
}

.monitor-block__details {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.1rem 0.7rem 0.65rem 1.85rem;
}

.monitor-block__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  font-family: var(--font-family-mono);
  font-size: 0.76rem;
}

.monitor-block__category {
  color: var(--color-text-strong);
  font-weight: 600;
}

.monitor-block__scores {
  font-family: var(--font-family-mono);
  font-size: 0.74rem;
  color: var(--color-text-subtle);
}

.monitor-block__code,
.monitor-block__preview {
  margin: 0;
  padding: 0.45rem 0.6rem;
  border-radius: 0.4rem;
  background: var(--color-bg-panel-strong);
  color: var(--color-text);
  font-size: 0.78rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.monitor-block__code {
  font-family: var(--font-family-mono);
}
</style>
