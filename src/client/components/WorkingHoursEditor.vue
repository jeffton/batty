<script setup lang="ts">
import { ChevronLeft } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";
import type { WorkingHours } from "@/shared/working-hours";

const props = defineProps<{
  schedule?: WorkingHours;
  savedSchedule?: WorkingHours;
  busy: boolean;
}>();
defineEmits<{ back: []; save: [schedule: WorkingHours | null] }>();
const back = ref<HTMLButtonElement>();
const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const enabled = ref(!!props.schedule);
const draft = ref<WorkingHours>(
  props.schedule || props.savedSchedule
    ? {
        ...(props.schedule ?? props.savedSchedule)!,
        days: [...(props.schedule ?? props.savedSchedule)!.days],
      }
    : {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        start: "09:00",
        end: "17:00",
        days: [1, 2, 3, 4, 5],
      },
);
const invalid = computed(() => {
  if (!enabled.value) return "";
  if (!draft.value.days.length) return "Choose at least one day.";
  if (draft.value.start === draft.value.end) return "Start and end must differ.";
  return "";
});
onMounted(() => back.value?.focus());

function toggle(day: number) {
  const { days } = draft.value;
  draft.value.days = days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort();
}
</script>

<template>
  <form @submit.prevent="$emit('save', enabled ? draft : null)">
    <div class="heading">
      <button
        ref="back"
        type="button"
        class="chrome-button chrome-button--icon"
        aria-label="Back to wellbeing"
        @click="$emit('back')"
      >
        <ChevronLeft />
      </button>
      <h2>Working hours</h2>
    </div>
    <label class="enable-row">
      <span>Use working hours</span>
      <input v-model="enabled" type="checkbox" role="switch" />
      <span class="switch" aria-hidden="true" />
    </label>
    <template v-if="enabled">
      <div class="times">
        <label>From<input v-model="draft.start" required type="time" /></label>
        <label>Until<input v-model="draft.end" required type="time" /></label>
      </div>
      <div class="days" role="group" aria-label="Start days">
        <button
          v-for="(day, index) in weekdays"
          :key="day"
          class="chrome-button"
          type="button"
          :aria-label="day"
          :aria-pressed="draft.days.includes(index + 1)"
          @click="toggle(index + 1)"
        >
          {{ day.slice(0, 2) }}
        </button>
      </div>
      <span v-if="draft.end && draft.start > draft.end">Ends the following day.</span>
    </template>
    <div v-if="invalid" role="alert">{{ invalid }}</div>
    <button class="chrome-button chrome-button--primary" :disabled="busy || !!invalid">Save</button>
  </form>
</template>

<style scoped>
form {
  display: grid;
  gap: 0.85rem;
  padding: 0 0.4rem 0.4rem;
  font-size: 0.95rem;
}
.heading {
  display: flex;
  align-items: center;
  margin-left: -0.5rem;
}
.heading h2 {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 600;
}
.enable-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
  cursor: pointer;
}
.enable-row input {
  position: absolute;
  opacity: 0;
}
.switch {
  width: 36px;
  height: 22px;
  box-sizing: border-box;
  background: var(--color-text-muted);
  border-radius: 12px;
  padding: 3px;
}
.switch::after {
  content: "";
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: white;
}
.enable-row input:checked + .switch {
  background: var(--color-success-contrast);
}
.enable-row input:checked + .switch::after {
  margin-left: auto;
}
.enable-row input:focus-visible + .switch {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.days,
.times {
  display: grid;
  gap: 0.2rem;
  grid-template-columns: repeat(7, minmax(0, 1fr));
}
.times {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.6rem;
}
.times label {
  min-width: 0;
}
.days button {
  min-width: 0;
  padding: 0;
  color: var(--color-text-subtle);
  font-size: 0.875rem;
  border-radius: 0.6rem;
}
.days [aria-pressed="true"] {
  color: var(--color-link);
}
input:not([type="checkbox"]) {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 0.4rem 0.55rem;
  border-radius: 0.7rem;
  border: 1px solid var(--color-border-strong);
  background: var(--color-bg-app);
  color: var(--color-text);
  font: inherit;
  font-size: 16px;
  margin-top: 0.2rem;
  color-scheme: light dark;
}
form > label {
  min-width: 0;
}
[role="alert"] {
  color: var(--color-error);
}
</style>
