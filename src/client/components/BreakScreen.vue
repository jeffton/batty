<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useAppStore } from "@/client/stores/app";
import { logoUrl } from "@/client/lib/appearance";
import { isWithinWorkingHours } from "@/shared/working-hours";
import { workingTimeLabel } from "@/client/lib/working-hours-label";
import { workingAvailability } from "@/shared/working-hours-boundary";

const props = defineProps<{ now: Date }>();
const store = useAppStore();
const screen = ref<HTMLDialogElement>();
const busy = ref(false);
const error = ref("");
const appearance = computed(() => store.settings.appearance);
const end = computed(() => new Date(store.wellbeing!.breakUntil));
const waitingForHours = computed(() => !isWithinWorkingHours(store.workingHours, end.value));
const resumeTime = computed(() => {
  const schedule = store.workingHours;
  if (!schedule) return end.value.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return workingTimeLabel(schedule, workingAvailability(schedule, end.value), props.now);
});
const pushNote = computed(() => {
  if (!store.wellbeing!.notificationsEnabled) return "Notifications are off.";
  return waitingForHours.value
    ? "Notifications will wait until working hours."
    : "Notifications will wait until you’re back.";
});

onMounted(() => screen.value!.showModal());
onBeforeUnmount(() => screen.value?.close());

async function resume() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await store.updateWellbeing({ action: "resume", breakUntil: store.wellbeing!.breakUntil });
  } catch (reason) {
    error.value = (reason as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <dialog
    ref="screen"
    class="break-screen"
    aria-labelledby="break-title"
    @cancel.prevent="resume"
    @keydown.stop
  >
    <div class="rest">
      <div class="scene" aria-hidden="true">
        <svg viewBox="0 0 232 186" fill="none">
          <defs>
            <linearGradient id="tropical-sun" x1="0" x2="0" y1="0" y2="1">
              <stop stop-color="#ffe4a3" />
              <stop offset="1" stop-color="#fc967a" />
            </linearGradient>
            <linearGradient id="colada" x1="0" x2="0" y1="0" y2="1">
              <stop stop-color="#fff5c9" />
              <stop offset="0.75" stop-color="#ffce6c" />
              <stop offset="1" stop-color="#f8a052" />
            </linearGradient>
          </defs>
          <circle cx="158" cy="61" r="44" fill="url(#tropical-sun)" />
          <path
            d="M13 135Q39 130 66 135T119 135T172 135T223 135M32 146Q58 142 84 146T136 146T207 146M57 157Q80 154 101 157T146 157T193 157"
            stroke="currentColor"
            stroke-width="4"
            stroke-linecap="round"
          />
          <image
            :href="logoUrl(appearance, '192')"
            x="31"
            y="23"
            width="130"
            height="130"
            transform="rotate(-6 96 88)"
          />
          <g stroke-linecap="round" stroke-linejoin="round">
            <path d="M100 106L132 96L176 129" stroke="#fff9ee" stroke-width="6" />
            <path
              d="M100 106L132 96L176 129"
              stroke="#e65e68"
              stroke-width="5"
              stroke-dasharray="5 6"
            />
            <path d="M190 82L180 117" stroke="#8c6437" stroke-width="2.5" />
            <path
              d="M166 85Q191 61 208 97Q200 91 194 94Q187 86 180 89Q176 83 166 85Z"
              fill="#ec675c"
            />
            <path d="M180 89Q185 74 192 76Q197 80 194 94Q187 86 180 89" fill="#ffaba0" />
            <path d="M174 146V160M161 162Q174 157 187 162Z" stroke="#80bbc0" stroke-width="5" />
            <path
              d="M155 108H193C192 119 186 121 190 130C198 151 151 151 158 130C162 121 156 119 155 108Z"
              fill="url(#colada)"
              stroke="#80bbc0"
              stroke-width="2.5"
            />
            <path d="M156 108Q164 101 173 106T193 108" stroke="#fff8d8" stroke-width="5" />
            <path d="M163 134Q162 139 169 140" stroke="#fff9da" stroke-width="3" />
            <path
              d="M190 107L198 95Q206 101 204 112Z"
              fill="#fcb440"
              stroke="#d58930"
              stroke-width="1.5"
            />
            <circle cx="183" cy="103" r="4.5" fill="#d33e4e" />
          </g>
        </svg>
      </div>
      <h1 id="break-title">
        {{ appearance.assistantName }} is taking a break.<br />You should too.
      </h1>
      <p>Agents keep working.<br />{{ pushNote }}</p>
      <div class="resume-time">Back at {{ resumeTime }}</div>
      <button
        type="button"
        class="chrome-button chrome-button--primary"
        :disabled="busy"
        @click="resume"
      >
        End break it’s urgent
      </button>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
  </dialog>
</template>

<style scoped>
.break-screen {
  position: fixed;
  inset: 0;
  width: 100%;
  max-width: none;
  height: 100dvh;
  max-height: none;
  margin: 0;
  border: 0;
  padding: 0;
  background: var(--color-bg-app);
  color: var(--color-text);
  overscroll-behavior: contain;
}
.rest {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  text-align: center;
  padding: max(1.5rem, var(--safe-area-top)) max(1rem, var(--safe-area-right))
    max(1.5rem, var(--safe-area-bottom)) max(1rem, var(--safe-area-left));
}
.scene {
  width: min(16rem, 76vw);
  color: color-mix(in srgb, var(--color-accent) 48%, var(--color-bg-app));
}
.scene svg {
  display: block;
}
h1 {
  margin: 0.6rem 0 0.8rem;
  font-size: 1.65rem;
  line-height: 1.18;
  font-weight: 600;
  overflow-wrap: anywhere;
  max-width: min(26rem, 100%);
}
p {
  margin: 0;
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}
p[role="alert"] {
  margin-top: 1rem;
  color: var(--color-error);
}
.resume-time {
  margin: 1.6rem 0 0.6rem;
  font-size: 0.95rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
button {
  padding: 0 1.25rem;
  min-height: 44px;
}
@media (prefers-reduced-motion: no-preference) {
  .scene {
    animation: drift 6s ease-in-out infinite;
  }
  @keyframes drift {
    50% {
      transform: translateY(-4px);
    }
  }
}
</style>
