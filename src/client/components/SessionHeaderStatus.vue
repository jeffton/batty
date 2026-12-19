<script setup lang="ts">
import { LoaderCircle, Wifi, WifiOff } from "@lucide/vue";
import { computed } from "vue";
import { describeStatus, type HeaderStatus } from "@/client/lib/header-status";

const props = defineProps<HeaderStatus & { compact?: boolean }>();
const connectionDescription = computed(() => describeStatus(props).connection);
const contextUsageLabel = computed(() => describeStatus(props).context);
const contextPercentValue = computed(() => {
  if (typeof props.contextPercent !== "number" || !Number.isFinite(props.contextPercent)) {
    return 0;
  }
  return Math.min(100, Math.max(0, props.contextPercent));
});
const contextArcStyle = computed(() => {
  const radius = 15.9155;
  const circumference = 2 * Math.PI * radius;
  const progress = circumference * (contextPercentValue.value / 100);

  return {
    strokeDasharray: `${progress} ${circumference}`,
    strokeDashoffset: "0",
  };
});
const contextArcClass = computed(() => {
  if (contextPercentValue.value >= 90) {
    return "session-header-status__context-arc--danger";
  }
  if (contextPercentValue.value >= 70) {
    return "session-header-status__context-arc--warn";
  }
  return "session-header-status__context-arc--good";
});
</script>

<template>
  <span class="session-header-status" :class="{ compact }">
    <span
      class="session-header-status__context"
      :class="{ 'session-header-status__context--unknown': props.contextPercent == null }"
      :aria-label="contextUsageLabel"
      :title="contextUsageLabel"
    >
      <svg class="session-header-status__context-chart" viewBox="0 0 36 36" aria-hidden="true">
        <circle class="session-header-status__context-track" cx="18" cy="18" r="15.9155" />
        <circle
          v-if="props.contextPercent != null"
          :class="['session-header-status__context-arc', contextArcClass]"
          :style="contextArcStyle"
          cx="18"
          cy="18"
          r="15.9155"
        />
      </svg>
    </span>

    <span
      class="session-header-status__connection"
      :aria-label="connectionDescription"
      :title="connectionDescription"
    >
      <span v-if="compact" class="dot" :class="connectionState" />
      <Wifi
        v-else-if="props.connectionState === 'online'"
        :size="15"
        class="session-header-status__connection-icon--online"
      />
      <LoaderCircle
        v-else-if="props.connectionState === 'connecting'"
        :size="15"
        class="session-header-status__connection-icon--connecting session-header-status__connection-icon--spin"
      />
      <WifiOff v-else :size="15" class="session-header-status__connection-icon--offline" />
    </span>
  </span>
</template>

<style scoped>
.session-header-status {
  display: inline-flex;
  align-items: center;
  column-gap: var(--chrome-action-gap);
  flex-shrink: 0;
}

.session-header-status__context,
.session-header-status__connection {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.6rem;
  height: 1.6rem;
  flex-shrink: 0;
}

.session-header-status__context-chart {
  width: 1.15rem;
  height: 1.15rem;
  transform: rotate(-90deg);
}

.session-header-status__context-track,
.session-header-status__context-arc {
  fill: none;
  stroke-width: 3.2;
}

.session-header-status__context-track {
  stroke: var(--color-border-soft);
}

.session-header-status__context--unknown .session-header-status__context-track {
  stroke-dasharray: 3 3;
}

.session-header-status__context-arc {
  stroke-linecap: round;
  transition:
    stroke-dasharray 180ms ease,
    stroke 180ms ease;
}

.session-header-status__context-arc--good,
.session-header-status__connection-icon--online {
  stroke: var(--color-success);
  color: var(--color-success);
}

.session-header-status__context-arc--warn {
  stroke: var(--color-warning);
}

.session-header-status__context-arc--danger {
  stroke: var(--color-error);
}

.session-header-status__connection-icon--connecting {
  color: var(--color-text-subtle);
}

.session-header-status__connection-icon--offline {
  color: var(--color-warning);
}

.session-header-status__connection-icon--spin {
  animation: session-header-status-spin 0.9s linear infinite;
}

@media (max-width: 360px) {
  .session-header-status__context,
  .session-header-status__connection {
    width: 20px;
  }
}

.compact {
  position: absolute;
  inset: 0;
  justify-content: center;
  pointer-events: none;
}
.compact .session-header-status__context,
.compact .session-header-status__context-chart {
  width: 36px;
  height: 36px;
}
.compact .session-header-status__context-chart circle {
  stroke-width: 2;
}
.compact .session-header-status__connection {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--color-bg-instance);
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-success);
}
.dot.connecting {
  border: 2px dotted var(--color-text-muted);
  background: none;
}
.dot.offline {
  background: var(--color-warning);
}
.dot.offline::before {
  content: "";
  display: block;
  width: 6px;
  margin: 3px 1px;
  border-top: 2px solid var(--color-bg-instance);
}
@keyframes session-header-status-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
