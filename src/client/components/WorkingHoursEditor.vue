<script setup lang="ts">
import { ChevronLeft } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";
import type { WorkingHours } from "@/shared/working-hours";

const props = defineProps<{ schedule?: WorkingHours; busy: boolean }>();
defineEmits<{ back: []; save: [schedule: WorkingHours | null] }>();
const back = ref<HTMLButtonElement>();
const zones = Intl.supportedValuesOf("timeZone");
const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const enabled = ref(!!props.schedule);
const draft = ref<WorkingHours>(
  props.schedule
    ? { ...props.schedule, days: [...props.schedule.days] }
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
      <label>Working hours<input v-model="enabled" type="checkbox" role="switch" /></label>
    </div>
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
      <label
        >Time zone<input
          v-model.trim="draft.timeZone"
          list="time-zones"
          required
          autocapitalize="off"
          spellcheck="false"
      /></label>
      <datalist id="time-zones">
        <option value="UTC" />
        <option v-for="zone in zones" :key="zone" :value="zone" />
      </datalist>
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
.heading,
.heading label {
  display: flex;
  align-items: center;
  font-size: 1.05rem;
  font-weight: 600;
}
.heading {
  margin-left: -0.5rem;
}
.heading label {
  flex: 1;
  justify-content: space-between;
  cursor: pointer;
  min-height: 44px;
}
.heading input {
  width: 20px;
  height: 20px;
  accent-color: var(--color-success-contrast);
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
