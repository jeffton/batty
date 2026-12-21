<script setup lang="ts">
import { computed } from "vue";
import { workingTimeLabel } from "@/client/lib/working-hours-label";
import type { WellbeingStatus } from "@/shared/wellbeing";
import type { WorkingHours } from "@/shared/working-hours";
import { workingAvailability } from "@/shared/working-hours-boundary";

const props = defineProps<{
  now: Date;
  schedule?: WorkingHours;
  wellbeing?: Pick<WellbeingStatus, "breakUntil" | "notificationsEnabled">;
}>();

const backAt = computed(() => {
  const { now, schedule, wellbeing } = props;
  const from = new Date(Math.max(now.getTime(), wellbeing?.breakUntil ?? 0));
  return schedule
    ? workingTimeLabel(schedule, workingAvailability(schedule, from), now)
    : from.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
});
</script>

<template>
  <p class="rest-note">
    Agents keep working.
    <template v-if="wellbeing">
      <br />
      {{
        wellbeing.notificationsEnabled
          ? "Notifications will wait until you’re back."
          : "Notifications are off."
      }}
    </template>
  </p>
  <p class="resume-time">Back at {{ backAt }}</p>
</template>

<style scoped>
.rest-note {
  margin: 0;
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}
.resume-time {
  margin: 1.6rem 0 0.6rem;
  font-size: 0.95rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
</style>
