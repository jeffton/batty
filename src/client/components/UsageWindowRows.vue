<script setup lang="ts">
import type { usageWindowDisplay } from "@/client/lib/provider-usage";

defineProps<{ rows: ReturnType<typeof usageWindowDisplay>[] }>();
</script>

<template>
  <div v-for="row in rows" :key="row.id" class="usage-details__window">
    <div>{{ row.label }}<template v-if="row.paceLabel"> · {{ row.paceLabel }}</template></div>
    <div v-if="row.resetLabel" class="usage-details__reset">{{ row.resetLabel }}</div>
  </div>
</template>

<style scoped>
.usage-details__window {
  line-height: 1.5;
}
.usage-details__reset {
  color: var(--color-text-subtle);
  font-size: 0.75rem;
}
</style>
