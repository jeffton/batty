<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { closeFailedTask } from "@/client/lib/api";
import type { SessionState } from "@/shared/types";

const props = defineProps<{
  session?: SessionState;
  enabled: boolean;
}>();

const confirming = ref(false);
const pending = ref(false);
const completed = ref(false);
const error = ref("");
const taskId = computed(() =>
  props.enabled &&
  props.session?.runFailure &&
  !props.session.isStreaming &&
  !props.session.isCompacting
    ? props.session.failedTaskId
    : null,
);

watch(taskId, () => {
  confirming.value = false;
  completed.value = false;
  error.value = "";
});

async function confirm(): Promise<void> {
  const id = taskId.value;
  if (id == null || pending.value) return;
  pending.value = true;
  error.value = "";
  try {
    await closeFailedTask(id);
    if (taskId.value === id) completed.value = true;
    confirming.value = false;
  } catch (cause) {
    if (taskId.value === id) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <div v-if="taskId != null && !completed" class="new-topic">
    <button v-if="!confirming" type="button" @click="confirming = true">New topic</button>
    <template v-else>
      <p>
        Messages since the last completed answer through the failed request stay in history but are
        excluded from future context. No previous action is undone or retried.
      </p>
      <div class="new-topic__buttons">
        <button type="button" :disabled="pending" @click="confirm">Confirm new topic</button>
        <button type="button" :disabled="pending" @click="confirming = false">Cancel</button>
      </div>
      <p v-if="error" class="new-topic__error" role="alert">{{ error }}</p>
    </template>
  </div>
</template>

<style scoped>
.new-topic {
  margin-bottom: 0.8rem;
  color: var(--color-text);
}

.new-topic p {
  margin: 0 0 0.5rem;
}

.new-topic__buttons {
  display: flex;
  gap: 0.5rem;
}

.new-topic__error {
  color: var(--color-error);
  margin-top: 0.5rem !important;
  overflow-wrap: anywhere;
}
</style>
