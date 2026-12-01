<script setup lang="ts">
import { ref } from "vue";
import { useAppStore } from "@/client/stores/app";

const store = useAppStore();
const saving = ref(false);
const error = ref("");

async function toggle(event: Event) {
  const input = event.target as HTMLInputElement;
  saving.value = true;
  error.value = "";
  try {
    await store.setAntigravityEnabled(input.checked);
  } catch (reason) {
    input.checked = store.settings.antigravityEnabled;
    error.value = reason instanceof Error ? reason.message : String(reason);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="settings-popover__editor">
    <label class="settings-popover__item-top">
      <span class="settings-popover__group-title">Antigravity CLI</span>
      <input
        type="checkbox"
        role="switch"
        :checked="store.settings.antigravityEnabled"
        :disabled="saving"
        @change="toggle"
      />
    </label>
    <div v-if="error" class="settings-popover__error" role="alert">{{ error }}</div>
  </div>
</template>

<style scoped>
input {
  width: 1.15rem;
  height: 1.15rem;
  margin: 0.6rem;
  accent-color: var(--color-success);
}
</style>
