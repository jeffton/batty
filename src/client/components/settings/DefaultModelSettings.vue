<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ModelConfigSelector from "@/client/components/ModelConfigSelector.vue";
import FallbackModelSettings from "./FallbackModelSettings.vue";
import { useAppStore } from "@/client/stores/app";
import {
  normalizeModelThinkingLevel,
  resolveModelThinkingOptions,
} from "@/client/lib/thinking-levels";

const props = defineProps<{ open: boolean }>();
const store = useAppStore();
const DEFAULT_MODEL_POPOVER_ID = "settings-default-model-popover";
const DEFAULT_MODEL_ANCHOR = "--settings-default-model-anchor";
const defaultModelSaving = ref(false);
const loadingModels = ref(false);
const defaultModelError = ref("");
const storedModelId = computed(() =>
  store.settings.defaultProvider && store.settings.defaultModel
    ? `${store.settings.defaultProvider}/${store.settings.defaultModel}`
    : undefined,
);
const savedVariant = computed(() =>
  storedModelId.value ? store.antigravityAliases?.[storedModelId.value] : undefined,
);
const defaultModelId = computed(() => savedVariant.value?.id ?? storedModelId.value);
const defaultModel = computed(() =>
  store.models.find((model) => model.id === defaultModelId.value),
);
const unavailableDefault = computed(
  () => store.settings.defaultProvider === "antigravity" && !store.settings.antigravityEnabled,
);
const defaultThinkingOptions = computed(() => resolveModelThinkingOptions(defaultModel.value));
const storedThinkingLevel = computed(
  () => savedVariant.value?.thinkingLevel ?? store.settings.defaultThinkingLevel,
);
const defaultThinkingLevel = computed(() =>
  defaultModel.value?.provider === "antigravity"
    ? (storedThinkingLevel.value ?? "")
    : normalizeModelThinkingLevel(defaultModel.value, storedThinkingLevel.value),
);
const defaultModelLabel = computed(
  () =>
    defaultModel.value?.label.split(" · ", 1)[0] ?? store.settings.defaultModel ?? "Select a model",
);

async function saveDefaultModel(modelId: string): Promise<void> {
  const model = store.models.find((candidate) => candidate.id === modelId);
  await saveDefaultModelConfig(
    modelId,
    model?.provider === "antigravity"
      ? model.thinkingLevels.find((level) => level === storedThinkingLevel.value)
      : normalizeModelThinkingLevel(model, storedThinkingLevel.value),
  );
}

async function saveDefaultThinkingLevel(thinkingLevel: string): Promise<void> {
  if (!defaultModelId.value) {
    return;
  }
  await saveDefaultModelConfig(defaultModelId.value, thinkingLevel);
}

async function saveDefaultModelConfig(modelId: string, thinkingLevel?: string): Promise<void> {
  defaultModelSaving.value = true;
  defaultModelError.value = "";
  try {
    await store.setDefaultModel(modelId, thinkingLevel);
  } catch (error) {
    defaultModelError.value = error instanceof Error ? error.message : String(error);
  } finally {
    defaultModelSaving.value = false;
  }
}

async function loadModels(): Promise<void> {
  if (loadingModels.value) return;
  loadingModels.value = true;
  defaultModelError.value = "";
  try {
    await store.refreshModels();
  } catch (error) {
    defaultModelError.value = error instanceof Error ? error.message : String(error);
  } finally {
    loadingModels.value = false;
  }
}

watch(
  [() => props.open, () => store.settings.antigravityEnabled],
  ([open]) => {
    if (!open) return;
    defaultModelError.value = "";
    if (
      store.settings.defaultProvider === "antigravity" &&
      !unavailableDefault.value &&
      !defaultModel.value
    )
      void loadModels();
  },
  { immediate: true },
);
</script>

<template>
  <div class="settings-popover__editor">
    <div class="settings-popover__group-title">Main model</div>
    <ModelConfigSelector
      :model-label="defaultModelLabel"
      :effort-label="
        defaultThinkingOptions.length > 0
          ? defaultThinkingLevel
          : loadingModels && !defaultModel
            ? 'Loading models…'
            : defaultModel?.provider === 'antigravity'
              ? undefined
              : 'Effort unavailable'
      "
      aria-label="Choose main model and effort"
      @refresh-models="loadModels"
      :popover-id="DEFAULT_MODEL_POPOVER_ID"
      :anchor-name="DEFAULT_MODEL_ANCHOR"
      :models="store.models"
      :current-model-id="defaultModelId"
      :current-thinking-level="defaultThinkingLevel"
      :thinking-options="defaultThinkingOptions"
      :disabled="defaultModelSaving"
      @set-model="saveDefaultModel"
      @set-thinking-level="saveDefaultThinkingLevel"
    />
    <div
      v-if="defaultModelError || store.antigravityDiscoveryError || unavailableDefault"
      class="settings-popover__error"
      role="alert"
    >
      {{
        defaultModelError ||
        store.antigravityDiscoveryError ||
        "Antigravity is disabled. Choose a different main model or enable it in Auth."
      }}
    </div>
  </div>
  <FallbackModelSettings scope="main" :open="props.open" />
</template>
