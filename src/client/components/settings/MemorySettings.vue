<script setup lang="ts">
import { Network, Save } from "@lucide/vue";
import { ref, watch } from "vue";
import FallbackModelSettings from "./FallbackModelSettings.vue";
import SettingsField from "./SettingsField.vue";
import SettingsModelSelector from "./SettingsModelSelector.vue";
import { useAppStore } from "@/client/stores/app";
import FullPopover from "../FullPopover.vue";
import MemoryTreeView from "@/client/views/MemoryTreeView.vue";

const props = defineProps<{ open?: boolean }>();
const treeOpen = ref(false);
const store = useAppStore();
const memoryLanguage = ref("");
const memoryLanguageSaving = ref(false);
const memoryLanguageError = ref("");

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
</script>

<template>
  <SettingsModelSelector
    title="Memory"
    button-label="Choose memory model and effort"
    popover-id="settings-memory-model-popover"
    anchor-name="--settings-memory-model-anchor"
    :open="props.open"
    :model-id="store.settings.memoryModel"
    :thinking-level="store.settings.memoryReasoning"
    default-antigravity-effort="low"
    unavailable-antigravity-message="Antigravity is disabled. Choose a different memory model or enable it in Auth."
    :save="(modelId, thinkingLevel) => store.setMemoryModel(modelId!, thinkingLevel)"
  />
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
