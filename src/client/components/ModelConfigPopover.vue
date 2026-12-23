<script setup lang="ts">
import type { ModelOption } from "@/shared/types";
import BasePopover from "@/client/components/BasePopover.vue";
import ThinkingLevelPicker from "@/client/components/ThinkingLevelPicker.vue";
import { Search } from "@lucide/vue";
import { computed, ref, watch } from "vue";

const props = defineProps<{
  popoverId: string;
  anchorName: string;
  models: ModelOption[];
  currentModelId?: string;
  currentThinkingLevel: string;
  thinkingOptions: string[];
  disabled?: boolean;
  placement?: "down" | "up";
  clearable?: boolean;
}>();

const emit = defineEmits<{
  setModel: [modelId: string];
  clearModel: [];
  setThinkingLevel: [thinkingLevel: string];
}>();

const modelFilter = ref("");

const filteredModels = computed(() => {
  const query = modelFilter.value.toLowerCase().trim();
  const models = query
    ? props.models.filter(
        (m) =>
          m.label.toLowerCase().includes(query) ||
          m.provider.toLowerCase().includes(query) ||
          m.id.toLowerCase().includes(query),
      )
    : props.models;

  return [...models].sort((a, b) => {
    const providerCmp = a.provider.localeCompare(b.provider);
    if (providerCmp !== 0) return providerCmp;
    return shortModelLabel(a).localeCompare(shortModelLabel(b));
  });
});

function shortModelLabel(model: Pick<ModelOption, "label">): string {
  return model.label.split(" · ", 1)[0] ?? model.label;
}

watch(
  () => document.getElementById(props.popoverId)?.matches(":popover-open"),
  (open) => {
    if (open) modelFilter.value = "";
  },
);
</script>

<template>
  <BasePopover
    :id="props.popoverId"
    floating
    :anchor-up="props.placement === 'up'"
    :align-viewport-right="props.placement === 'up'"
    :class="['mc-popover', props.placement === 'up' ? 'mc-popover--up' : '']"
    :style="{ 'position-anchor': props.anchorName }"
  >
    <ThinkingLevelPicker
      v-if="props.thinkingOptions.length > 0"
      :options="props.thinkingOptions"
      :current="props.currentThinkingLevel"
      :disabled="props.disabled"
      @change="emit('setThinkingLevel', $event)"
    />

    <div class="mc-popover__search-row">
      <Search :size="14" class="mc-popover__search-icon" />
      <input
        v-model="modelFilter"
        class="mc-popover__search"
        type="text"
        placeholder="Filter models…"
        :disabled="props.disabled"
      />
    </div>

    <div class="mc-popover__models">
      <button
        v-if="props.clearable"
        type="button"
        :class="['mc-popover__model', !props.currentModelId ? 'is-active' : '']"
        :disabled="props.disabled"
        @click="emit('clearModel')"
      >
        <span class="mc-popover__model-name">None</span>
      </button>
      <button
        v-for="model in filteredModels"
        :key="model.id"
        type="button"
        :class="['mc-popover__model', model.id === props.currentModelId ? 'is-active' : '']"
        :disabled="props.disabled"
        @click="emit('setModel', model.id)"
      >
        <span class="mc-popover__model-name">{{ shortModelLabel(model) }}</span>
        <span class="mc-popover__model-provider">{{ model.provider }}</span>
      </button>
      <div v-if="filteredModels.length === 0" class="mc-popover__empty">No models match.</div>
    </div>
  </BasePopover>
</template>

<style scoped>
:global(.mc-popover) {
  display: none;
}

:global(.mc-popover:popover-open) {
  position: fixed;
  position-area: block-end span-inline-start;
  position-try-fallbacks:
    block-end span-inline-end,
    block-start span-inline-start,
    block-start span-inline-end;
  width: min(22rem, calc(100vw - var(--safe-area-left) - var(--safe-area-right) - 1rem));
  max-width: calc(100vw - var(--safe-area-left) - var(--safe-area-right) - 1rem);
  height: auto;
  max-height: min(32rem, calc(100dvh - var(--safe-area-top) - var(--safe-area-bottom) - 4rem));
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0.5rem;

  gap: 0.35rem;
}

:global(.mc-popover--up:popover-open) {
  position-area: none;
  position-try-fallbacks: none;
  top: auto;
  right: auto;
  left: auto;
  margin: 0;
}

.mc-popover__search-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.35rem 0.5rem;
  background: var(--color-chrome-hover);
  border-radius: var(--chrome-control-radius);
}

.mc-popover__search-row:focus-within {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
}

.mc-popover__search-icon {
  color: var(--color-text-subtle);
  flex-shrink: 0;
}

.mc-popover__search {
  flex: 1;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 0.88rem;
  outline: none;
  padding: 0;
}

.mc-popover__models {
  flex: 0 1 auto;
  min-height: min(14rem, calc(100dvh - var(--safe-area-top) - var(--safe-area-bottom) - 12rem));
  max-height: min(22rem, calc(100dvh - var(--safe-area-top) - var(--safe-area-bottom) - 12rem));
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.mc-popover__model {
  min-height: 44px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
  width: 100%;
  text-align: left;
  border: 0;
  border-radius: 0.4rem;
  background: transparent;
  color: inherit;
  padding: 0.4rem 0.5rem;
  font-size: 0.88rem;
  transition: background 80ms ease;
}

@media (hover: hover) {
  .mc-popover__model:hover:not(.is-active) {
    background: var(--color-chrome-hover);
  }
}

.mc-popover__model.is-active {
  background: var(--color-user-bg);
  color: var(--color-user-text);
}

.mc-popover__model-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mc-popover__model-provider {
  font-size: 0.78rem;
  color: var(--color-text-subtle);
  text-transform: capitalize;
  flex-shrink: 0;
}

.mc-popover__empty {
  padding: 0.6rem 0.5rem;
  color: var(--color-text-subtle);
  font-size: 0.85rem;
}
</style>
