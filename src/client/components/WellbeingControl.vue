<script setup lang="ts">
import { Bell, ChevronRight, Clock3, Palmtree } from "@lucide/vue";
import { computed, nextTick, onUnmounted, ref } from "vue";
import { isWithinWorkingHours } from "@/shared/working-hours";
import { BREAK_MINUTES, type WellbeingCommand } from "@/shared/wellbeing";
import { useAppStore } from "@/client/stores/app";
import { workingTimeLabel } from "@/client/lib/working-hours-label";
import { workingAvailability, workingDayEnd } from "@/shared/working-hours-boundary";
import BasePopover from "./BasePopover.vue";
import WorkingHoursEditor from "./WorkingHoursEditor.vue";

const store = useAppStore();
const menu = ref<InstanceType<typeof BasePopover>>();
const hoursButton = ref<HTMLButtonElement>();
const editing = ref(false);
const busy = ref(false);
const error = ref("");
const denied = ref(false);
const enabled = computed(() => store.wellbeing?.notificationsEnabled !== false);
const hours = computed(() => store.workingHours);
const now = ref(Date.now());
const dayReturn = computed(() => {
  const schedule = hours.value;
  const time = new Date(now.value + store.serverClockOffset);
  if (!schedule || !isWithinWorkingHours(schedule, time)) return;
  const end = new Date(workingDayEnd(schedule, time.getTime()));
  return workingTimeLabel(schedule, workingAvailability(schedule, end), time);
});
let timer: ReturnType<typeof setTimeout>;
function checkTime() {
  now.value = Date.now();
  timer = setTimeout(checkTime, 60_000 - ((now.value + store.serverClockOffset) % 60_000));
}
onUnmounted(() => clearTimeout(timer));

function durationLabel(minutes: number) {
  if (minutes < 60) return `Pause for ${minutes} minutes`;
  return minutes === 60 ? "Pause for 1 hour" : `Pause for ${minutes / 60} hours`;
}

function opened(event: Event) {
  editing.value = false;
  error.value = "";
  clearTimeout(timer);
  if ((event as ToggleEvent).newState === "open") {
    checkTime();
    denied.value = window.Notification?.permission === "denied";
  }
}

async function back() {
  error.value = "";
  editing.value = false;
  await nextTick();
  hoursButton.value?.focus();
}

async function change(command: WellbeingCommand) {
  error.value = "";
  busy.value = true;
  try {
    if (
      command.action === "notifications" &&
      command.enabled &&
      window.Notification?.permission === "default"
    )
      denied.value = (await Notification.requestPermission()) === "denied";
    await store.updateWellbeing(command);
    if (command.action === "notifications" && command.enabled) await store.syncNotifications();
    if (command.action === "start" || command.action === "restOfDay") menu.value?.hidePopover();
    if (command.action === "hours") await back();
  } catch (reason) {
    error.value = (reason as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <button
    type="button"
    class="chrome-button chrome-button--icon wellbeing-trigger"
    aria-label="Wellbeing"
    title="Wellbeing"
    popovertarget="wellbeing"
  >
    <Palmtree />
  </button>
  <BasePopover
    id="wellbeing"
    ref="menu"
    class="wellbeing"
    role="dialog"
    aria-label="Wellbeing"
    floating
    align-viewport-right
    anchor-down
    @toggle="opened"
  >
    <WorkingHoursEditor
      v-if="editing"
      :schedule="hours"
      :saved-schedule="store.wellbeing?.savedWorkingHours"
      :busy="busy"
      @back="back"
      @save="change({ action: 'hours', schedule: $event })"
    />
    <template v-else>
      <h2>Take a break</h2>
      <div class="durations">
        <button
          v-for="minutes in BREAK_MINUTES"
          :key="minutes"
          type="button"
          class="chrome-button chrome-button--primary"
          :disabled="busy"
          :class="{ minutes: minutes < 60 }"
          :aria-label="durationLabel(minutes)"
          @click="change({ action: 'start', minutes })"
        >
          {{ minutes < 60 ? minutes + " min" : minutes / 60 + " h" }}
        </button>
        <button
          v-if="dayReturn"
          type="button"
          class="chrome-button chrome-button--primary day-end"
          :disabled="busy"
          @click="change({ action: 'restOfDay' })"
        >
          Until {{ dayReturn }}
        </button>
      </div>
      <button
        type="button"
        role="switch"
        aria-label="Notifications on all devices"
        :aria-checked="enabled"
        class="row chrome-button"
        :disabled="busy"
        @click="change({ action: 'notifications', enabled: !enabled })"
      >
        <Bell />
        <span
          >Notifications<small v-if="store.wellbeing?.queued"
            >{{ store.wellbeing.queued }} waiting</small
          ></span
        >
        <span class="switch" />
      </button>
      <p v-if="denied && enabled" class="notice">Notifications are blocked in this browser.</p>
      <button
        ref="hoursButton"
        type="button"
        class="row chrome-button"
        :disabled="busy"
        @click="
          editing = true;
          error = '';
        "
      >
        <Clock3 />
        <span
          >Working hours<small>{{ hours ? hours.start + " – " + hours.end : "Off" }}</small></span
        >
        <ChevronRight />
      </button>
    </template>
    <p v-if="error" class="notice" role="alert">{{ error }}</p>
  </BasePopover>
</template>

<style scoped>
:global(.wellbeing) {
  width: min(21rem, calc(100vw - 1rem));
  padding: 0.6rem;
  overflow-y: auto;
  font-size: 1rem;
}
h2 {
  font-size: 1.05rem;
  margin: 0.35rem 0.6rem 0.75rem;
  font-weight: 600;
}
.durations {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: 0.4rem;
  padding: 0 0.4rem 1rem;
  margin-bottom: 0.4rem;
  border-bottom: 1px solid var(--color-chrome-border);
}
.durations button {
  grid-column: span 3;
  min-height: 44px;
  padding-inline: 0.3rem;
}
.durations .minutes {
  grid-column: span 4;
}
.durations .day-end {
  grid-column: 1 / -1;
}
.row.chrome-button {
  --chrome-button-ink: var(--color-text);
  display: grid;
  grid-template-columns: auto 1fr auto;
  height: auto;
  text-align: left;
  width: 100%;
  gap: 0.8rem;
  padding: 0.55rem 0.6rem;
}
.row svg.lucide {
  width: 19px;
  height: 19px;
  color: var(--color-text-muted);
}
.row small,
.notice {
  display: block;
  font-size: 0.875rem;
  font-weight: 400;
  color: var(--color-text-muted);
}
.notice {
  margin: 0 0.6rem 0.4rem;
  overflow-wrap: anywhere;
}
.notice[role="alert"] {
  color: var(--color-error);
}
.switch {
  width: 36px;
  height: 22px;
  background: var(--color-text-muted);
  border-radius: 12px;
  padding: 3px;
}
.switch::after {
  content: "";
  display: block;
  border-radius: 50%;
  width: 16px;
  height: 16px;
  background: white;
}
[aria-checked="true"] .switch {
  background: var(--color-success-contrast);
}
[aria-checked="true"] .switch::after {
  margin-left: auto;
}
</style>
