<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import BasePopover from "@/client/components/BasePopover.vue";
import { rewind } from "@/client/lib/api";
import { sessionHistoryCursor } from "@/client/lib/session-stream";
import { rewindableReplies } from "@/client/lib/rewind-reply";
import type { SessionState, UiMessage } from "@/shared/types";

const props = defineProps<{ session?: SessionState; enabled: boolean }>();
const popoverId = `rewind-${useId()}`;
const popover = ref<InstanceType<typeof BasePopover>>();
const pending = ref(false);
const error = ref("");
const selected = ref<{
  message: UiMessage;
  after: number;
  through: number;
  cursor: string;
  lastId?: string;
} | null>(null);
const available = computed(() =>
  Boolean(
    props.enabled &&
    props.session &&
    !props.session.isStreaming &&
    !props.session.isCompacting &&
    !props.session.pendingMessageCount &&
    !props.session.hasMoreRecentMessages,
  ),
);
const eligibleReply = computed(() => rewindableReplies(props.session, props.enabled));
function canSelect(message: UiMessage): boolean {
  return eligibleReply.value(message);
}
function clear(): void {
  selected.value = null;
}
function cancel(): void {
  popover.value?.hidePopover();
  clear();
}
function select(message: UiMessage): void {
  if (!canSelect(message)) return;
  const cursor = sessionHistoryCursor(props.session)!;
  const through = Number(cursor.split(":")[0]);
  if (!Number.isSafeInteger(through)) return;
  selected.value = {
    message,
    after: Number(message.id),
    through,
    cursor,
    lastId: props.session?.messages.at(-1)?.id,
  };
  error.value = "";
  popover.value?.element?.showPopover();
}
watch(
  [
    () => sessionHistoryCursor(props.session),
    () => props.session?.messages.at(-1)?.id,
    available,
    () => (selected.value ? canSelect(selected.value.message) : true),
  ],
  ([cursor, lastId, ready, eligible]) => {
    if (
      selected.value &&
      (cursor !== selected.value.cursor || lastId !== selected.value.lastId || !ready || !eligible)
    )
      cancel();
  },
);
async function confirm(): Promise<void> {
  const selection = selected.value;
  if (pending.value || !selection || !canSelect(selection.message)) return;
  pending.value = true;
  error.value = "";
  try {
    await rewind(selection.after, selection.through);
    cancel();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    pending.value = false;
  }
}
defineExpose({ canSelect, select });
</script>

<template>
  <div class="rewind-action">
    <BasePopover
      :id="popoverId"
      ref="popover"
      class="rewind-dialog"
      floating
      role="dialog"
      :aria-labelledby="`${popoverId}-title`"
      @toggle="
        (event: Event) => {
          if ((event as ToggleEvent).newState === 'closed') clear();
        }
      "
    >
      <h2 :id="`${popoverId}-title`">Rewind to this reply</h2>
      <p>
        This reply stays. Future requests skip the conversation after it. History and direct notices
        stay; nothing is undone. Active subagents keep working.
      </p>
      <p v-if="error" class="rewind-dialog__error" role="alert">{{ error }}</p>
      <div class="rewind-dialog__buttons">
        <button class="chrome-button" autofocus type="button" :disabled="pending" @click="cancel">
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
:global(.rewind-dialog) {
  display: none;
}
:global(.rewind-dialog:popover-open) {
  display: block;
  width: min(26rem, calc(100vw - 1rem));
  max-height: calc(100dvh - 1rem);
  overflow: auto;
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
