<script setup lang="ts">
import { X } from "@lucide/vue";
import { ref } from "vue";
import { useAppStore } from "@/client/stores/app";
import { useDeadline } from "@/client/lib/wellbeing";

const store = useAppStore();
const nudged = useDeadline("nudgeUntil");
const busy = ref(false);

async function choose(pause: boolean) {
  busy.value = true;
  try {
    await store.updateWellbeing(pause ? { action: "start", minutes: 5 } : { action: "dismiss" });
  } catch (error) {
    store.lastError = (error as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="nudged" class="nudge">
    <div class="bubble">
      <span role="status">Time for a break?</span>
      <button
        class="chrome-button"
        type="button"
        aria-label="Take a 5 minute break"
        :disabled="busy"
        @click="choose(true)"
      >
        Take 5
      </button>
      <button
        class="chrome-button chrome-button--icon"
        type="button"
        aria-label="Dismiss break reminder"
        :disabled="busy"
        @click="choose(false)"
      >
        <X />
      </button>
    </div>
  </div>
</template>

<style scoped>
.nudge {
  flex: 0 0 100%;
  min-width: 0;
  display: flex;
  justify-content: flex-end;
  padding-top: 10px;
}
.bubble {
  --palm-from-end: calc(var(--button-size) * 1.5 + var(--header-gap));

  position: relative;
  display: flex;
  align-items: center;
  background: var(--color-accent-soft);
  color: var(--color-text);
  border-radius: 1.15rem;
  padding-left: 1rem;
  font-size: 0.95rem;
  transform-origin: calc(100% - var(--palm-from-end)) top;
}
.bubble::before {
  position: absolute;
  bottom: 100%;
  right: calc(var(--palm-from-end) - 6px);
  content: "";
  width: 12px;
  height: 7px;
  background: inherit;
  clip-path: polygon(50% 0, 100% 100%, 0 100%);
  pointer-events: none;
}
.bubble button {
  flex: none;
  min-height: 44px;
}
.bubble .chrome-button--icon {
  --chrome-button-ink: var(--color-text-muted);
}
.bubble svg.lucide {
  width: 17px;
  height: 17px;
}
@media (prefers-reduced-motion: no-preference) {
  .bubble {
    animation: unfurl 180ms ease-out;
  }
  @keyframes unfurl {
    from {
      opacity: 0;
      transform: scale(0.85);
    }
  }
}
</style>
