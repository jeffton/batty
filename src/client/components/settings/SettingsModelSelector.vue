<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ModelConfigSelector from "@/client/components/ModelConfigSelector.vue";
import { resolveModelThinkingOptions } from "@/client/lib/thinking-levels";
import { useAppStore } from "@/client/stores/app";
import type { ModelOption } from "@/shared/types";

const props = defineProps<{
  title: string;
  buttonLabel: string;
  popoverId: string;
  anchorName: string;
  open?: boolean;
  modelId?: string;
  thinkingLevel?: string;
  modelOnly?: boolean;
  defaultAntigravityEffort?: string;
  fallbackModelName?: string;
  emptyLabel?: string;
  unavailableAntigravityMessage: string;
  alwaysShowAntigravityDiscoveryError?: boolean;
  excludeVirtual?: boolean;
  clearable?: boolean;
  resolveNativeThinkingLevel?: (
    model: ModelOption | undefined,
    current: string | undefined,
  ) => string | undefined;
  save: (modelId: string | null, thinkingLevel?: string) => Promise<void>;
}>();

const store = useAppStore();
const saving = ref(false);
const loadingModels = ref(false);
const error = ref("");

const availableModels = computed(() =>
  props.excludeVirtual ? store.models.filter((model) => !model.virtual) : store.models,
);
const savedVariant = computed(() =>
  props.modelId ? store.antigravityAliases?.[props.modelId] : undefined,
);
const resolvedModelId = computed(() => savedVariant.value?.id ?? props.modelId);
const selectedModel = computed(() =>
  availableModels.value.find((model) => model.id === resolvedModelId.value),
);
const isAntigravity = computed(() => props.modelId?.startsWith("antigravity/") === true);
const unavailableAntigravity = computed(
  () => isAntigravity.value && !store.settings.antigravityEnabled,
);
const modelLabel = computed(() => {
  if (!resolvedModelId.value) return props.emptyLabel ?? "Select a model";
  return (
    selectedModel.value?.label.split(" · ", 1)[0] ??
    props.fallbackModelName ??
    resolvedModelId.value
  );
});
const thinkingOptions = computed(() => {
  const model = selectedModel.value;
  if (!model || props.modelOnly) return [];
  if (model.provider !== "antigravity" && model.reasoning === false) return [];
  return resolveModelThinkingOptions(model);
});
const storedThinkingLevel = computed(
  () => savedVariant.value?.thinkingLevel ?? props.thinkingLevel,
);
const currentThinkingLevel = computed(() => {
  if (!resolvedModelId.value) return "";
  const level = storedThinkingLevel.value;
  return level && thinkingOptions.value.includes(level) ? level : "";
});
const effortLabel = computed(() => {
  if (!resolvedModelId.value || props.modelOnly) return undefined;
  if (currentThinkingLevel.value) return currentThinkingLevel.value;
  if (loadingModels.value && !selectedModel.value) return "Loading models…";
  return undefined;
});
const displayError = computed(
  () =>
    error.value ||
    (props.alwaysShowAntigravityDiscoveryError || isAntigravity.value
      ? store.antigravityDiscoveryError
      : "") ||
    (unavailableAntigravity.value ? props.unavailableAntigravityMessage : ""),
);

async function loadModels(): Promise<void> {
  if (loadingModels.value) return;
  loadingModels.value = true;
  error.value = "";
  try {
    await store.refreshModels();
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    loadingModels.value = false;
  }
}

async function runSave(modelId: string | null, thinkingLevel?: string): Promise<void> {
  saving.value = true;
  error.value = "";
  try {
    await props.save(modelId, thinkingLevel);
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    saving.value = false;
  }
}

async function selectModel(modelId: string): Promise<void> {
  if (props.modelOnly) return runSave(modelId);
  const model = availableModels.value.find((candidate) => candidate.id === modelId);
  let thinkingLevel: string | undefined;
  if (model?.provider === "antigravity") {
    thinkingLevel =
      model.thinkingLevels.find((level) => level === storedThinkingLevel.value) ??
      model.thinkingLevels.find((level) => level === props.defaultAntigravityEffort) ??
      model.thinkingLevels[0];
  } else if (props.resolveNativeThinkingLevel) {
    thinkingLevel = props.resolveNativeThinkingLevel(model, storedThinkingLevel.value);
  }
  await runSave(modelId, thinkingLevel);
}

async function selectThinkingLevel(thinkingLevel: string): Promise<void> {
  if (!resolvedModelId.value) return;
  await runSave(resolvedModelId.value, thinkingLevel);
}

watch(
  [() => props.open, () => store.settings.antigravityEnabled, () => props.modelId],
  ([open]) => {
    if (!open) return;
    error.value = "";
    if (isAntigravity.value && !unavailableAntigravity.value && !selectedModel.value)
      void loadModels();
  },
  { immediate: true },
);
</script>

<template>
  <div class="settings-popover__editor">
    <div class="settings-popover__group-title">{{ props.title }}</div>
    <ModelConfigSelector
      :popover-id="props.popoverId"
      :anchor-name="props.anchorName"
      :model-label="modelLabel"
      :effort-label="effortLabel"
      :aria-label="props.buttonLabel"
      :models="availableModels"
      :current-model-id="resolvedModelId"
      :current-thinking-level="currentThinkingLevel"
      :thinking-options="thinkingOptions"
      :disabled="saving"
      :clearable="props.clearable"
      @refresh-models="loadModels"
      @set-model="selectModel"
      @clear-model="runSave(null)"
      @set-thinking-level="selectThinkingLevel"
    />
    <div v-if="displayError" class="settings-popover__error" role="alert">
      {{ displayError }}
    </div>
  </div>
</template>
