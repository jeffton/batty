<script setup lang="ts">
import { computed } from "vue";
import SettingsModelSelector from "./SettingsModelSelector.vue";
import FallbackModelSettings from "./FallbackModelSettings.vue";
import { normalizeModelThinkingLevel } from "@/client/lib/thinking-levels";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ open: boolean }>();
const store = useAppStore();
const storedModelId = computed(() =>
  store.settings.defaultProvider && store.settings.defaultModel
    ? `${store.settings.defaultProvider}/${store.settings.defaultModel}`
    : undefined,
);
</script>

<template>
  <SettingsModelSelector
    title="Main model"
    button-label="Choose main model and effort"
    popover-id="settings-default-model-popover"
    anchor-name="--settings-default-model-anchor"
    :open="props.open"
    :model-id="storedModelId"
    :thinking-level="store.settings.defaultThinkingLevel"
    default-antigravity-effort="medium"
    :fallback-model-name="store.settings.defaultModel"
    empty-label="Select a model"
    unavailable-antigravity-message="Antigravity is disabled. Choose a different main model or enable it in Auth."
    always-show-antigravity-discovery-error
    :resolve-native-thinking-level="normalizeModelThinkingLevel"
    :save="(modelId, thinkingLevel) => store.setDefaultModel(modelId!, thinkingLevel)"
  />
  <FallbackModelSettings scope="main" :open="props.open" />
</template>
