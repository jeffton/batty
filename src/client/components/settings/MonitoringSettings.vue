<script setup lang="ts">
import { computed, ref, watch } from "vue";
import DeleteButton from "@/client/components/DeleteButton.vue";
import SettingsField from "./SettingsField.vue";
import SettingsModelSelector from "./SettingsModelSelector.vue";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ open?: boolean }>();
const store = useAppStore();
const saving = ref(false);
const error = ref("");
const apiKey = ref("");
const savingKey = ref(false);
const keyError = ref("");

const enabled = computed(() => store.settings.monitoringEnabled === true);
const keyConfigured = computed(() => store.settings.typesafeKeyConfigured === true);
const fallbackConfigured = computed(() => Boolean(store.settings.monitoringFallbackModel));
const runtimeNotice = computed(() => {
  if (!enabled.value) return "";
  if (!fallbackConfigured.value) return "Inactive — select a fallback model.";
  if (!keyConfigured.value) {
    return "Provider blocks only until a Jev API key is set.";
  }
  return "";
});

async function toggle(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  saving.value = true;
  error.value = "";
  try {
    await store.setMonitoringEnabled(input.checked);
  } catch (reason) {
    input.checked = enabled.value;
    error.value = reason instanceof Error ? reason.message : String(reason);
  } finally {
    saving.value = false;
  }
}
async function updateKey(value: string | null): Promise<void> {
  savingKey.value = true;
  keyError.value = "";
  apiKey.value = "";
  try {
    await store.setTypesafeApiKey(value);
  } catch (reason) {
    keyError.value = reason instanceof Error ? reason.message : String(reason);
  } finally {
    savingKey.value = false;
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      apiKey.value = "";
      keyError.value = "";
    }
  },
);
</script>

<template>
  <section class="settings-popover__section" aria-label="Monitoring settings">
    <div class="settings-popover__editor">
      <label class="settings-popover__item-top">
        <span class="settings-popover__group-title">Agent monitoring</span>
        <input
          class="monitoring-settings__switch"
          type="checkbox"
          role="switch"
          aria-label="Agent monitoring"
          :checked="enabled"
          :disabled="saving"
          @change="toggle"
        />
      </label>
      <div v-if="runtimeNotice" class="settings-popover__help" data-testid="monitoring-status">
        {{ runtimeNotice }}
      </div>
      <div v-if="error" class="settings-popover__error" role="alert">{{ error }}</div>
    </div>

    <form class="settings-popover__editor" @submit.prevent="updateKey(apiKey.trim())">
      <div class="monitoring-settings__status">
        <span class="settings-popover__group-title">TypeSafe Jev</span>
        <span
          class="monitoring-settings__badge"
          :class="
            keyConfigured
              ? 'monitoring-settings__badge--ready'
              : 'monitoring-settings__badge--missing'
          "
          aria-live="polite"
          data-testid="typesafe-key-status"
        >
          {{ keyConfigured ? "API key set" : "No API key" }}
        </span>
      </div>
      <SettingsField>
        <input
          v-model="apiKey"
          class="settings-popover__input"
          type="password"
          aria-label="TypeSafe API key"
          placeholder="API key"
          autocomplete="new-password"
          :disabled="savingKey"
        />
        <template #action>
          <button
            class="settings-popover__action settings-popover__action--primary"
            type="submit"
            :disabled="savingKey || !apiKey.trim()"
          >
            {{ keyConfigured ? "Replace key" : "Save key" }}
          </button>
          <DeleteButton
            v-if="keyConfigured"
            class="settings-popover__action"
            label="Remove TypeSafe API key"
            :disabled="savingKey"
            @confirm="updateKey(null)"
          />
        </template>
      </SettingsField>
      <div v-if="keyError" class="settings-popover__error" role="alert">{{ keyError }}</div>
    </form>

    <SettingsModelSelector
      title="Fallback model"
      button-label="Choose monitoring fallback model"
      popover-id="settings-monitoring-fallback-model-popover"
      anchor-name="--settings-monitoring-fallback-model-anchor"
      :open="props.open"
      :model-id="store.settings.monitoringFallbackModel"
      model-only
      empty-label="None"
      unavailable-antigravity-message="Antigravity is disabled. Choose a different fallback model or enable it in Auth."
      exclude-virtual
      clearable
      :save="(id) => store.setMonitoringFallbackModel(id)"
    />
  </section>
</template>

<style scoped>
.monitoring-settings__switch {
  width: 1.15rem;
  height: 1.15rem;
  margin: 0.6rem;
  accent-color: var(--color-success);
}

.monitoring-settings__status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.monitoring-settings__badge {
  font-family: var(--font-family-mono);
  font-size: 0.78rem;
  padding: 0.22rem 0.55rem;
  border-radius: 999px;
  border: 1px solid var(--color-border-soft);
}

.monitoring-settings__badge--ready {
  color: var(--color-success);
  border-color: color-mix(in oklch, var(--color-success) 40%, var(--color-border-soft));
}

.monitoring-settings__badge--missing {
  color: var(--color-text-muted);
}
</style>
