<script setup lang="ts">
import { computed, ref } from "vue";
import ModelConfigSelector from "@/client/components/ModelConfigSelector.vue";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ scope: "main" | "memory" }>();
const store = useAppStore();
const models = computed(() =>
  store.models.filter((model) => !model.virtual && (props.scope === "main" || !model.agentOnly)),
);
const modelId = computed(() =>
  props.scope === "main" ? store.settings.mainFallbackModel : store.settings.memoryFallbackModel,
);
const modelLabel = computed(
  () => models.value.find((model) => model.id === modelId.value)?.label ?? modelId.value ?? "None",
);
const saving = ref(false);
const error = ref("");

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
      @refresh-models="store.refreshModels"
      @set-model="save"
      @clear-model="save(null)"
    />
    <div v-if="error" class="settings-popover__error" role="alert">{{ error }}</div>
  </div>
</template>
