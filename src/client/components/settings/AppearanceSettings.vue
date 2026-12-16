<script setup lang="ts">
import { Check, Save } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useAppStore } from "@/client/stores/app";
import { logoUrl } from "@/client/lib/appearance";
import { APP_COLOR_OPTIONS, COSTUMES, type AppAppearance } from "@/shared/appearance";
import SettingsField from "./SettingsField.vue";

const props = defineProps<{ open: boolean }>();
const store = useAppStore();
const saved = computed(() => store.settings.appearance);
const name = ref(saved.value.assistantName);
const pending = ref<Partial<AppAppearance>>();
const selection = computed(() => ({ ...saved.value, ...pending.value }));
const error = ref("");

async function save(patch: Partial<AppAppearance>) {
  pending.value = patch;
  error.value = "";
  try {
    await store.setAppearance(patch);
    if (patch.assistantName) name.value = saved.value.assistantName;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason);
  } finally {
    pending.value = undefined;
  }
}

function saveName() {
  const assistantName = name.value.trim();
  if (assistantName) void save({ assistantName });
}

watch(
  () => saved.value.assistantName,
  (next, old) => {
    if (name.value === old) name.value = next;
  },
);
watch(
  () => props.open,
  () => {
    error.value = "";
  },
);
</script>

<template>
  <SettingsField label="Assistant name">
    <input
      v-model="name"
      name="assistant-name"
      class="settings-popover__input settings-popover__input--title"
      type="text"
      autocomplete="off"
      :disabled="!!pending"
      @keydown.enter.prevent="saveName"
    />
    <template #action>
      <button
        class="settings-popover__action settings-popover__action--primary"
        type="button"
        aria-label="Save assistant name"
        :disabled="!!pending || !name.trim()"
        @click="saveName"
      >
        <Save :size="14" /> {{ pending?.assistantName ? "Saving…" : "Save" }}
      </button>
    </template>
  </SettingsField>

  <fieldset class="settings-popover__color-fieldset">
    <legend>Costume</legend>
    <div class="settings-popover__costumes">
      <label
        v-for="costume in COSTUMES"
        :key="costume.id"
        class="settings-popover__action settings-popover__color-option"
      >
        <input
          type="radio"
          name="costume"
          :checked="selection.costume === costume.id"
          :value="costume.id"
          :disabled="!!pending && pending.costume !== costume.id"
          @change="save({ costume: costume.id })"
        />
        <img
          loading="lazy"
          :src="logoUrl({ color: selection.color, costume: costume.id }, '192')"
          alt=""
        />
        <span>{{ costume.label }}</span>
      </label>
    </div>
  </fieldset>

  <fieldset class="settings-popover__color-fieldset">
    <legend>Color</legend>
    <div class="settings-popover__colors">
      <label
        v-for="color in APP_COLOR_OPTIONS"
        :key="color.id"
        class="settings-popover__action settings-popover__color-option"
        :title="color.label"
      >
        <input
          type="radio"
          name="app-color"
          :checked="selection.color === color.id"
          :value="color.id"
          :disabled="!!pending && pending.color !== color.id"
          @change="save({ color: color.id })"
        />
        <span
          class="settings-popover__color-swatch"
          :style="{
            backgroundImage: `linear-gradient(135deg, ${color.light} 50%, ${color.dark} 50%)`,
          }"
        >
          <Check v-if="selection.color === color.id" :size="15" :stroke-width="3" />
        </span>
        <span>{{ color.label }}</span>
      </label>
    </div>
  </fieldset>
  <div v-if="error" class="settings-popover__error" role="alert">{{ error }}</div>
</template>
