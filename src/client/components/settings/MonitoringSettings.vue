<script setup lang="ts">
import { computed, ref } from "vue";
import SettingsModelSelector from "./SettingsModelSelector.vue";
import { useAppStore } from "@/client/stores/app";

const props = defineProps<{ open?: boolean }>();
const store = useAppStore();
const saving = ref(false);
const error = ref("");

const enabled = computed(() => store.settings.monitoringEnabled === true);
const keyConfigured = computed(() => store.settings.typesafeKeyConfigured === true);
const fallbackConfigured = computed(() => Boolean(store.settings.monitoringFallbackModel));
const runtimeNotice = computed(() => {
  if (!enabled.value) return "";
  if (!fallbackConfigured.value) return "Inactive — select a fallback model.";
  if (!keyConfigured.value) {
    return "Provider blocks only — set TYPESAFE_API_KEY in Auth → Environment for Jev gating.";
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

    <div class="monitoring-settings__status" data-testid="typesafe-key-status">
      <span class="settings-popover__group-title">TypeSafe Jev</span>
      <span
        class="monitoring-settings__badge"
        :class="
          keyConfigured
            ? 'monitoring-settings__badge--ready'
            : 'monitoring-settings__badge--missing'
        "
      >
        {{ keyConfigured ? "TYPESAFE_API_KEY set" : "TYPESAFE_API_KEY missing" }}
      </span>
    </div>

    <SettingsModelSelector
      title="Fallback model"
      button-label="Choose monitoring fallback model and effort"
      popover-id="settings-monitoring-fallback-model-popover"
      anchor-name="--settings-monitoring-fallback-model-anchor"
      :open="props.open"
      :model-id="store.settings.monitoringFallbackModel"
      :thinking-level="store.settings.monitoringFallbackReasoning"
      default-antigravity-effort="medium"
      empty-label="None"
      unavailable-antigravity-message="Antigravity is disabled. Choose a different fallback model or enable it in Auth."
      exclude-virtual
      clearable
      :save="(id, level) => store.setMonitoringFallbackModel(id, level)"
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
