<script setup lang="ts">
import { ChevronRight, ShieldAlert } from "@lucide/vue";
import { computed } from "vue";
import MarkdownBlock from "@/client/components/MarkdownBlock.vue";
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

const toolCallSummaries = computed(() => {
  if (props.event.toolCalls?.length) {
    return props.event.toolCalls.map((call) =>
      call.args ? `${call.name}(${call.args})` : call.name,
    );
  }
  if (!props.event.toolName) return [];
  return [
    props.event.toolArgs
      ? `${props.event.toolName}(${props.event.toolArgs})`
      : props.event.toolName,
  ];
});

const bodyKind = computed<"tool_call" | "reply" | "detail" | undefined>(() => {
  if (toolCallSummaries.value.length > 0) return "tool_call";
  if (props.event.preview) return "reply";
  if (props.event.detail) return "detail";
  return undefined;
});

const extraDetail = computed(() => (bodyKind.value !== "detail" ? props.event.detail : undefined));
</script>

<template>
  <div class="monitor-block" :class="{ 'monitor-block--failed': props.event.outcome === 'failed' }">
    <div v-if="bodyKind" class="monitor-block__content">
      <template v-if="bodyKind === 'tool_call'">
        <pre v-for="(call, index) in toolCallSummaries" :key="index" class="monitor-block__code">{{
          call
        }}</pre>
      </template>
      <MarkdownBlock
        v-else-if="bodyKind === 'reply' && props.event.preview"
        class="monitor-block__reply"
        :text="props.event.preview"
      />
      <div v-else-if="props.event.detail" class="monitor-block__detail-text">
        {{ props.event.detail }}
      </div>
    </div>

    <details
      class="monitor-block__disclosure"
      :class="{ 'monitor-block__disclosure--attached': Boolean(bodyKind) }"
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
        <div v-if="extraDetail" class="monitor-block__extra-detail">
          {{ extraDetail }}
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped>
.monitor-block {
  border: 1px dashed var(--color-border-strong);
  border-radius: 0.55rem;
  background: color-mix(in oklch, var(--color-bg-panel) 55%, transparent);
  color: var(--color-text-muted);
  overflow: hidden;
}

.monitor-block--failed {
  border-color: color-mix(in oklch, var(--color-error) 55%, var(--color-border-strong));
}

.monitor-block__content {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.55rem 0.7rem;
  color: color-mix(in oklch, var(--color-text) 78%, var(--color-text-muted));
}

.monitor-block__reply {
  font-size: 0.94rem;
  line-height: 1.5;
}

.monitor-block__code,
.monitor-block__detail-text {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.45;
}

.monitor-block__code {
  font-family: var(--font-family-mono);
  font-size: 0.8rem;
}

.monitor-block__detail-text {
  font-size: 0.86rem;
}

.monitor-block__disclosure--attached {
  border-top: 1px dashed color-mix(in oklch, var(--color-border-strong) 75%, transparent);
}

.monitor-block__summary {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.42rem 0.7rem;
  font-size: 0.82rem;
  color: var(--color-text-muted);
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

.monitor-block__disclosure[open] .monitor-block__chevron {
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
  gap: 0.35rem;
  padding: 0.05rem 0.7rem 0.6rem 1.85rem;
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

.monitor-block__extra-detail {
  padding: 0.4rem 0.55rem;
  border-radius: 0.4rem;
  background: var(--color-bg-panel-strong);
  color: var(--color-text);
  font-size: 0.78rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
