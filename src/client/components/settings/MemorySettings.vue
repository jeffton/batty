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

const treeOpen = ref(false);
const store = useAppStore();
const memoryLanguage = ref("");
const memoryLanguageSaving = ref(false);
const memoryLanguageError = ref("");
const memoryModelSaving = ref(false);
const memoryModelError = ref("");
const memoryModels = computed(() => store.models.filter((model) => !model.agentOnly));
const memoryModel = computed(() =>
  memoryModels.value.find((model) => model.id === store.settings.memoryModel),
);
const memoryModelLabel = computed(
  () => memoryModel.value?.label.split(" · ", 1)[0] ?? store.settings.memoryModel,
);
const memoryThinkingOptions = computed(() =>
  memoryModel.value?.reasoning ? resolveModelThinkingOptions(memoryModel.value) : [],
);
const memoryThinkingLabel = computed(() =>
  memoryThinkingOptions.value.includes(store.settings.memoryReasoning)
    ? store.settings.memoryReasoning
    : undefined,
);
watch(
  () => store.settings.memoryLanguage,
  (language) => {
    memoryLanguage.value = language;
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
      @refresh-models="store.refreshModels"
      popover-id="settings-memory-model-popover"
      anchor-name="--settings-memory-model-anchor"
      :models="memoryModels"
      :current-model-id="store.settings.memoryModel"
      :current-thinking-level="store.settings.memoryReasoning"
      :thinking-options="memoryThinkingOptions"
      :disabled="memoryModelSaving"
      @set-model="saveMemoryModel"
      @set-thinking-level="saveMemoryModel(store.settings.memoryModel, $event)"
    />
    <div v-if="memoryModelError" class="settings-popover__error" role="alert">
      {{ memoryModelError }}
    </div>
  </div>
  <FallbackModelSettings scope="memory" />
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
