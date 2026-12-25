<script setup lang="ts">
import SettingsModelSelector from "./SettingsModelSelector.vue";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ open?: boolean }>();
const store = useAppStore();
</script>

<template>
  <SettingsModelSelector
    title="Memory fallback"
    button-label="Choose memory fallback model and effort"
    popover-id="settings-memory-fallback-model-popover"
    anchor-name="--settings-memory-fallback-model-anchor"
    :open="props.open"
    :model-id="store.settings.memoryFallbackModel"
    :thinking-level="store.settings.memoryFallbackReasoning"
    :default-antigravity-effort="store.settings.memoryReasoning || 'low'"
    empty-label="None"
    unavailable-antigravity-message="Antigravity is disabled. Choose a different memory fallback model or enable it in Auth."
    exclude-virtual
    clearable
    :save="(id, level) => store.setMemoryFallbackModel(id, level)"
  />
</template>
