<script setup lang="ts">
import { computed } from "vue";
import SettingsModelSelector from "./SettingsModelSelector.vue";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ scope: "main" | "memory"; open?: boolean }>();
const store = useAppStore();
const modelId = computed(() =>
  props.scope === "main" ? store.settings.mainFallbackModel : store.settings.memoryFallbackModel,
);
const thinkingLevel = computed(() =>
  props.scope === "main"
    ? store.settings.mainFallbackThinkingLevel
    : store.settings.memoryFallbackReasoning,
);
const defaultAntigravityEffort = computed(() =>
  props.scope === "main"
    ? (store.settings.defaultThinkingLevel ?? "medium")
    : store.settings.memoryReasoning || "low",
);
</script>

<template>
  <SettingsModelSelector
    :title="props.scope === 'main' ? 'Main fallback' : 'Memory fallback'"
    :button-label="`Choose ${props.scope} fallback model and effort`"
    :popover-id="`settings-${props.scope}-fallback-model-popover`"
    :anchor-name="`--settings-${props.scope}-fallback-model-anchor`"
    :open="props.open"
    :model-id="modelId"
    :thinking-level="thinkingLevel"
    :default-antigravity-effort="defaultAntigravityEffort"
    empty-label="None"
    :unavailable-antigravity-message="`Antigravity is disabled. Choose a different ${props.scope} fallback model or enable it in Auth.`"
    exclude-virtual
    clearable
    :save="
      (id, level) =>
        props.scope === 'main'
          ? store.setMainFallbackModel(id, level)
          : store.setMemoryFallbackModel(id, level)
    "
  />
</template>
