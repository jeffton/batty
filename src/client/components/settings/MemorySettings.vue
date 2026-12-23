<script setup lang="ts">
import { Network, Save } from "@lucide/vue";
import FallbackModelSettings from "./FallbackModelSettings.vue";
import SettingsField from "./SettingsField.vue";
import { computed, ref, watch } from "vue";
import ModelConfigSelector from "@/client/components/ModelConfigSelector.vue";
import { resolveModelThinkingOptions } from "@/client/lib/thinking-levels";
import { useAppStore } from "@/client/stores/app";

import FullPopover from "../FullPopover.vue";
import MemoryTreeView from "@/client/views/MemoryTreeView.vue";

const props = defineProps<{ open?: boolean }>();
const treeOpen = ref(false);
const store = useAppStore();
const memoryLanguage = ref("");
const memoryLanguageSaving = ref(false);
const memoryLanguageError = ref("");
const memoryModelSaving = ref(false);
const loadingModels = ref(false);
const memoryModelError = ref("");
const savedVariant = computed(() => store.antigravityAliases?.[store.settings.memoryModel]);
const memoryModelId = computed(() => savedVariant.value?.id ?? store.settings.memoryModel);
const memoryModel = computed(() => store.models.find((model) => model.id === memoryModelId.value));
const isAntigravityMemory = computed(() => store.settings.memoryModel.startsWith("antigravity/"));
const unavailableMemory = computed(
  () => isAntigravityMemory.value && !store.settings.antigravityEnabled,
);
const memoryModelLabel = computed(
  () => memoryModel.value?.label.split(" · ", 1)[0] ?? store.settings.memoryModel,
);
const memoryThinkingOptions = computed(() =>
  memoryModel.value?.provider === "antigravity" || memoryModel.value?.reasoning
    ? resolveModelThinkingOptions(memoryModel.value)
    : [],
);
const storedMemoryThinkingLevel = computed(
  () => savedVariant.value?.thinkingLevel ?? store.settings.memoryReasoning,
);
const memoryThinkingLabel = computed(() =>
  memoryThinkingOptions.value.includes(storedMemoryThinkingLevel.value)
    ? storedMemoryThinkingLevel.value
    : loadingModels.value && !memoryModel.value
      ? "Loading models…"
      : undefined,
);
watch(
  () => store.settings.memoryLanguage,
  (language) => {
    memoryLanguage.value = language;
  },
  { immediate: true },
);

async function loadModels(): Promise<void> {
  if (loadingModels.value) return;
  loadingModels.value = true;
  memoryModelError.value = "";
  try {
    await store.refreshModels();
  } catch (error) {
    memoryModelError.value = error instanceof Error ? error.message : String(error);
  } finally {
    loadingModels.value = false;
  }
}

watch(
  [() => props.open, () => store.settings.antigravityEnabled],
  ([open]) => {
    if (!open) return;
    memoryModelError.value = "";
    if (isAntigravityMemory.value && !unavailableMemory.value && !memoryModel.value)
      void loadModels();
  },
  { immediate: true },
);

async function saveMemoryLanguage(): Promise<void> {
  memoryLanguageSaving.value = true;
  memoryLanguageError.value = "";
  try {
    await store.setMemoryLanguage(memoryLanguage.value.trim());
    memoryLanguage.value = store.settings.memoryLanguage;
  } catch (error) {
    memoryLanguageError.value = error instanceof Error ? error.message : String(error);
  } finally {
    memoryLanguageSaving.value = false;
  }
}

async function selectMemoryModel(modelId: string): Promise<void> {
  const model = store.models.find((candidate) => candidate.id === modelId);
  const thinkingLevel =
    model?.provider === "antigravity"
      ? model.thinkingLevels.find((level) => level === storedMemoryThinkingLevel.value)
      : undefined;
  await saveMemoryModel(modelId, thinkingLevel);
}

async function saveMemoryModel(modelId: string, thinkingLevel?: string): Promise<void> {
  memoryModelSaving.value = true;
  memoryModelError.value = "";
  try {
    await store.setMemoryModel(modelId, thinkingLevel);
  } catch (error) {
    memoryModelError.value = error instanceof Error ? error.message : String(error);
  } finally {
    memoryModelSaving.value = false;
  }
}
</script>

<template>
  <div class="settings-popover__editor">
    <div class="settings-popover__group-title">Memory</div>
    <ModelConfigSelector
      :model-label="memoryModelLabel"
      :effort-label="memoryThinkingLabel"
      aria-label="Choose memory model and effort"
      @refresh-models="loadModels"
      popover-id="settings-memory-model-popover"
      anchor-name="--settings-memory-model-anchor"
      :models="store.models"
      :current-model-id="memoryModelId"
      :current-thinking-level="storedMemoryThinkingLevel"
      :thinking-options="memoryThinkingOptions"
      :disabled="memoryModelSaving"
      @set-model="selectMemoryModel"
      @set-thinking-level="saveMemoryModel(memoryModelId, $event)"
    />
    <div
      v-if="
        memoryModelError ||
        (isAntigravityMemory && store.antigravityDiscoveryError) ||
        unavailableMemory
      "
      class="settings-popover__error"
      role="alert"
    >
      {{
        memoryModelError ||
        (isAntigravityMemory ? store.antigravityDiscoveryError : "") ||
        "Antigravity is disabled. Choose a different memory model or enable it in Auth."
      }}
    </div>
  </div>
  <FallbackModelSettings scope="memory" :open="props.open" />
  <form class="settings-popover__editor" @submit.prevent="saveMemoryLanguage">
    <SettingsField label="Memory language">
      <input
        v-model="memoryLanguage"
        class="settings-popover__input"
        type="text"
        autocomplete="off"
        :disabled="memoryLanguageSaving"
      />
      <template #action>
        <button
          class="settings-popover__action settings-popover__action--primary"
          type="submit"
          :disabled="memoryLanguageSaving || !memoryLanguage.trim()"
        >
          <Save :size="14" /> {{ memoryLanguageSaving ? "Saving…" : "Save" }}
        </button>
      </template>
    </SettingsField>
    <div v-if="memoryLanguageError" class="settings-popover__error" role="alert">
      {{ memoryLanguageError }}
    </div>
  </form>
  <button class="settings-popover__action" type="button" popovertarget="settings-memory-tree">
    <Network :size="16" aria-hidden="true" /> Memory tree
  </button>
  <FullPopover
    class="settings-popover"
    popover-id="settings-memory-tree"
    title="Memory tree"
    @toggle="treeOpen = ($event as ToggleEvent).newState === 'open'"
  >
    <MemoryTreeView v-if="treeOpen" embedded />
  </FullPopover>
</template>
