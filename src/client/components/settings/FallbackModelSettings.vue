<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ModelConfigSelector from "@/client/components/ModelConfigSelector.vue";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ scope: "main" | "memory"; open?: boolean }>();
const store = useAppStore();
const models = computed(() => store.models.filter((model) => !model.virtual));
const modelId = computed(() =>
  props.scope === "main" ? store.settings.mainFallbackModel : store.settings.memoryFallbackModel,
);
const isAntigravityFallback = computed(() => modelId.value?.startsWith("antigravity/") === true);
const unavailableFallback = computed(
  () => isAntigravityFallback.value && !store.settings.antigravityEnabled,
);
const selectedModel = computed(() => models.value.find((model) => model.id === modelId.value));
const modelLabel = computed(() => selectedModel.value?.label ?? modelId.value ?? "None");
const saving = ref(false);
const loadingModels = ref(false);
const error = ref("");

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

async function save(id: string | null) {
  saving.value = true;
  error.value = "";
  try {
    if (props.scope === "main") await store.setMainFallbackModel(id);
    else await store.setMemoryFallbackModel(id);
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    saving.value = false;
  }
}

watch(
  [() => props.open, () => store.settings.antigravityEnabled, modelId],
  ([open]) => {
    if (!open) return;
    error.value = "";
    if (isAntigravityFallback.value && !unavailableFallback.value && !selectedModel.value)
      void loadModels();
  },
  { immediate: true },
);
</script>

<template>
  <div class="settings-popover__editor">
    <div class="settings-popover__group-title">Fallback model</div>
    <ModelConfigSelector
      :popover-id="`settings-${scope}-fallback-model-popover`"
      :anchor-name="`--settings-${scope}-fallback-model-anchor`"
      :model-label="modelLabel"
      :aria-label="`Choose ${scope} fallback model`"
      :models="models"
      :current-model-id="modelId"
      current-thinking-level=""
      :thinking-options="[]"
      :disabled="saving"
      clearable
      @refresh-models="loadModels"
      @set-model="save"
      @clear-model="save(null)"
    />
    <div v-if="error || unavailableFallback" class="settings-popover__error" role="alert">
      {{
        error ||
        `Antigravity is disabled. Choose a different ${scope} fallback model or enable it in Auth.`
      }}
    </div>
  </div>
</template>
