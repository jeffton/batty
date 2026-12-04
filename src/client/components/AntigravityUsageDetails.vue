<script setup lang="ts">
import type { AntigravityUsage } from "@/shared/types";
import { usageWindowDisplay } from "@/client/lib/provider-usage";
import UsageWindowRows from "./UsageWindowRows.vue";

defineProps<{ usage?: AntigravityUsage; now: number }>();

const messages = {
  loading: "Loading quotas…",
  disabled: "Disabled in Settings → Auth.",
  "not-installed": "Antigravity CLI is not installed.",
  "signed-out": "Run agy on the Batty host to sign in.",
  unavailable: "Could not load Antigravity quotas.",
};
</script>

<template>
  <section class="antigravity-usage">
    <h3>Antigravity CLI</h3>
    <template v-if="usage?.status === 'available'">
      <div v-for="group in usage.groups" :key="group.name" class="antigravity-usage__group">
        <h4 v-if="group.name !== 'Gemini Models'">{{ group.name }}</h4>
        <UsageWindowRows :rows="group.windows.map((window) => usageWindowDisplay(window, now))" />
      </div>
    </template>
    <p v-else aria-live="polite">{{ messages[usage?.status ?? "loading"] }}</p>
  </section>
</template>

<style scoped>
.antigravity-usage,
.antigravity-usage__group {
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
.antigravity-usage p {
  color: var(--color-text-subtle);
}
</style>
