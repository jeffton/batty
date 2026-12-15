<script setup lang="ts">
import { Rewind } from "@lucide/vue";
import { computed, ref, useId, watch } from "vue";
import BasePopover from "@/client/components/BasePopover.vue";
import { closeFailedTask, rewind } from "@/client/lib/api";
import { sessionHistoryCursor } from "@/client/lib/session-stream";
import type { SessionState, UiMessage } from "@/shared/types";

const props = defineProps<{ session?: SessionState; enabled: boolean }>();
const emit = defineEmits<{ selection: [id: string | null] }>();
const popoverId = `rewind-${useId()}`;
const popover = ref<InstanceType<typeof BasePopover>>();
const pending = ref(false);
const completed = ref(false);
const error = ref("");
const selected = ref<{
  message: UiMessage;
  before: number;
  through: number;
  cursor: string;
  lastId?: string;
} | null>(null);
const taskId = computed(() =>
  props.enabled &&
  props.session?.runFailure &&
  !props.session.isStreaming &&
  !props.session.isCompacting
    ? props.session.failedTaskId
    : null,
);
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
function canSelect(message: UiMessage): boolean {
  if (!available.value || message.role !== "user" || !/^[1-9]\d*$/.test(message.id)) return false;
  const id = Number(message.id);
  const cursor = sessionHistoryCursor(props.session);
  return (
    Number.isSafeInteger(id) &&
    !!cursor &&
    id <= Number(cursor.split(":")[0]) &&
    !(props.session?.rewoundRanges ?? []).some((range) => range.after < id && id <= range.through)
  );
}
function clear(): void {
  selected.value = null;
  emit("selection", null);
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
    before: Number(message.id),
    through,
    cursor,
    lastId: props.session?.messages.at(-1)?.id,
  };
  emit("selection", message.id);
  error.value = "";
  popover.value?.element?.showPopover();
}
function openFailure(): void {
  clear();
  error.value = "";
}
watch(taskId, () => {
  if (!selected.value) popover.value?.hidePopover();
  completed.value = false;
  error.value = "";
});
watch(
  [() => sessionHistoryCursor(props.session), () => props.session?.messages.at(-1)?.id, available],
  ([cursor, lastId, ready]) => {
    if (
      selected.value &&
      (cursor !== selected.value.cursor || lastId !== selected.value.lastId || !ready)
    )
      cancel();
  },
);
const preview = computed(() =>
  selected.value?.message.role === "user"
    ? selected.value.message.blocks
        .map((block) => {
          if (block.type === "text") return block.text;
          if (block.type === "image") return block.name ?? "Image attachment";
          if (block.type === "attachment") return block.file.name;
          return "";
        })
        .filter(Boolean)
        .join("\n") || "Attachment"
    : "",
);
async function confirm(): Promise<void> {
  const selection = selected.value;
  const id = taskId.value;
  if (pending.value || (selection ? !canSelect(selection.message) : id == null)) return;
  pending.value = true;
  error.value = "";
  try {
    if (selection) await rewind(selection.before, selection.through);
    else {
      await closeFailedTask(id!);
      if (taskId.value === id) completed.value = true;
    }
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
    <button
      v-if="taskId != null && !completed"
      class="chrome-button"
      type="button"
      aria-haspopup="dialog"
      :popovertarget="popoverId"
      @click="openFailure"
    >
      <Rewind :size="16" /> Rewind
    </button>
    <BasePopover
      :id="popoverId"
      ref="popover"
      class="rewind-dialog"
      floating
      role="dialog"
      aria-label="Rewind"
      @toggle="
        (event: Event) => {
          if ((event as ToggleEvent).newState === 'closed') clear();
        }
      "
    >
      <h2>Rewind</h2>
      <div v-if="selected" class="rewind-dialog__preview">{{ preview }}</div>
      <p v-if="selected">
        Future requests skip this message and the conversation that follows. History and
        notifications stay; nothing is undone. Active subagents keep working.
      </p>
      <p v-else>
        New requests skip the failed exchange since the last completed answer. Nothing is deleted or
        undone. Active subagents keep working and post results here.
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
.rewind-action:has(> button) {
  margin-bottom: 0.8rem;
}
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
.rewind-dialog__preview {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 10rem;
  overflow: auto;
  padding: 0.6rem;
  margin-bottom: 0.8rem;
  background: var(--color-user-bg);
  border-radius: 0.5rem;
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
