<script setup lang="ts">
import AppearanceSettings from "./AppearanceSettings.vue";
import { computed, ref } from "vue";
import { useAppStore } from "@/client/stores/app";
import MemorySettings from "./MemorySettings.vue";
import DefaultModelSettings from "./DefaultModelSettings.vue";
import AgentsFileSettings from "./AgentsFileSettings.vue";

const props = defineProps<{ open: boolean }>();
const store = useAppStore();
const assistantWorkspaceSaving = ref(false);
const assistantWorkspaceError = ref("");
const assistantWorkspaceId = computed(
  () => store.workspaces.find((workspace) => workspace.isAssistant)?.id ?? "",
);

async function saveAssistantWorkspace(event: Event): Promise<void> {
  assistantWorkspaceSaving.value = true;
  assistantWorkspaceError.value = "";
  try {
    await store.setAssistantWorkspace((event.target as HTMLSelectElement).value);
  } catch (error) {
    assistantWorkspaceError.value = error instanceof Error ? error.message : String(error);
  } finally {
    assistantWorkspaceSaving.value = false;
  }
}
</script>

<template>
  <section class="settings-popover__section" aria-label="Assistant settings">
    <AppearanceSettings :open="props.open" />
    <DefaultModelSettings :open="props.open" />
    <AgentsFileSettings />
    <label class="settings-popover__field">
      <span>Assistant workspace</span>
      <select
        class="settings-popover__select"
        :value="assistantWorkspaceId"
        :disabled="assistantWorkspaceSaving"
        @change="saveAssistantWorkspace"
      >
        <option disabled value="">Choose workspace</option>
        <option v-for="workspace in store.workspaces" :key="workspace.id" :value="workspace.id">
          {{ workspace.label }}
        </option>
      </select>
    </label>
    <div v-if="assistantWorkspaceError" class="settings-popover__error" role="alert">
      {{ assistantWorkspaceError }}
    </div>
    <MemorySettings :open="props.open" />
  </section>
</template>
