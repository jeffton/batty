<script setup lang="ts">
import type { AntigravityUsage } from "@/shared/types";
import { formatShortDateTime } from "@/client/lib/formatting";

defineProps<{ usage?: AntigravityUsage }>();

const messages = {
  disabled: "Disabled in Settings → Auth.",
  "not-installed": "Antigravity CLI is not installed.",
  "signed-out": "Run agy on the Batty host to sign in.",
  unavailable: "Could not load Antigravity quotas.",
};
</script>

<template>
  <section class="antigravity-usage">
    <h3>Antigravity CLI</h3>
    <p v-if="!usage" aria-live="polite">Loading quotas…</p>
    <p v-else-if="usage.status !== 'available'" aria-live="polite">{{ messages[usage.status] }}</p>
    <template v-else>
      <div v-for="group in usage.groups" :key="group.name">
        <h4>{{ group.name }}</h4>
        <div class="antigravity-usage__windows">
          <div v-for="window in group.windows" :key="window.id">
            <span>{{ window.label }} · {{ window.remaining }}% left</span>
            <div v-if="window.resetsAt !== null" class="antigravity-usage__reset">
              Resets {{ formatShortDateTime(window.resetsAt) }}
            </div>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.antigravity-usage {
  display: grid;
  gap: 0.4rem;
}
.antigravity-usage h3,
.antigravity-usage h4,
.antigravity-usage p {
  margin: 0;
  font: inherit;
}
.antigravity-usage h3 {
  font-weight: 600;
}
.antigravity-usage h4 {
  font-weight: 500;
  color: var(--color-text-strong);
}
.antigravity-usage p,
.antigravity-usage__reset {
  color: var(--color-text-subtle);
}
.antigravity-usage__windows {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.25rem 0.55rem;
}
.antigravity-usage__reset {
  font-size: 0.75rem;
}
</style>
