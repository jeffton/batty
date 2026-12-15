<script setup lang="ts">
import { Rewind } from "@lucide/vue";
import { computed, ref, useId, watch } from "vue";
import BasePopover from "@/client/components/BasePopover.vue";
import { closeFailedTask } from "@/client/lib/api";
import type { SessionState } from "@/shared/types";

const props = defineProps<{ session?: SessionState; enabled: boolean }>();
const popoverId = `rewind-${useId()}`;
const popover = ref<InstanceType<typeof BasePopover>>();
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
  popover.value?.hidePopover();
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
    popover.value?.hidePopover();
  } catch (cause) {
    if (taskId.value === id) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <div v-if="taskId != null && !completed" class="rewind-action">
    <button class="chrome-button" type="button" aria-haspopup="dialog" :popovertarget="popoverId">
      <Rewind :size="16" /> Rewind
    </button>
    <BasePopover
      :id="popoverId"
      ref="popover"
      class="rewind-dialog"
      floating
      role="dialog"
      aria-label="Rewind"
    >
      <h2>Rewind</h2>
      <p>
        New requests skip the failed exchange since the last completed answer. Nothing is deleted or
        undone. Active subagents keep working and post results here.
      </p>
      <p v-if="error" class="rewind-dialog__error" role="alert">{{ error }}</p>
      <div class="rewind-dialog__buttons">
        <button
          class="chrome-button"
          autofocus
          type="button"
          :disabled="pending"
          :popovertarget="popoverId"
          popovertargetaction="hide"
        >
          Cancel
        </button>
        <button
          class="chrome-button chrome-button--primary"
          type="button"
          :disabled="pending"
          @click="confirm"
        >
          Rewind
        </button>
      </div>
    </BasePopover>
  </div>
</template>

<style scoped>
.rewind-action {
  margin-bottom: 0.8rem;
}
:global(.rewind-dialog) {
  display: none;
}
:global(.rewind-dialog:popover-open) {
  display: block;
  width: min(22rem, calc(100vw - 1rem));
  margin: auto;
  inset: 0;
  padding: 1rem;
}
.rewind-dialog h2 {
  margin: 0 0 0.5rem;
  font-size: 1rem;
  color: var(--color-text-strong);
}
.rewind-dialog p {
  margin: 0 0 0.8rem;
}
.rewind-dialog__buttons {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}
.rewind-dialog__error {
  color: var(--color-error);
  overflow-wrap: anywhere;
}
</style>
