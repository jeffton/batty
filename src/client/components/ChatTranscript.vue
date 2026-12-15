<script setup lang="ts">
import { ArrowDown, Rewind } from "@lucide/vue";
import { Virtualizer } from "virtua/vue";
import { computed, ref } from "vue";
import { rewoundRangeLookup } from "@/client/lib/rewound-ranges";
import ChatMessage from "@/client/components/ChatMessage.vue";
import RewindAction from "@/client/components/RewindAction.vue";
import type { SessionState, UiMessage } from "@/shared/types";
import TranscriptDetailsButton from "@/client/components/TranscriptDetailsButton.vue";
import type { TranscriptDisplayEntry } from "@/client/lib/transcript-display";

const props = withDefaults(
  defineProps<{
    historyEntries: TranscriptDisplayEntry[];
    tailEntries: TranscriptDisplayEntry[];
    keptHistoryIndexes: number[];
    isStreaming: boolean;
    runFailure?: string | null;
    session?: SessionState;
    allowRewind?: boolean;
    isPinnedToBottom: boolean;
    allowSessionPopovers?: boolean;
  }>(),
  {
    allowSessionPopovers: true,
  },
);

const emit = defineEmits<{
  jumpToLatest: [];
  toggleDetails: [sectionKey: string];
}>();

const isRewound = computed(() => rewoundRangeLookup(props.session?.rewoundRanges ?? []));
const rewindAction = ref<InstanceType<typeof RewindAction>>();
function canRewind(message: UiMessage): boolean {
  return rewindAction.value?.canSelect(message) ?? false;
}
function selectRewind(message: UiMessage): void {
  rewindAction.value?.select(message);
}

const transcript = ref<HTMLElement | null>(null);
const transcriptTop = ref<HTMLElement | null>(null);
const transcriptTail = ref<HTMLElement | null>(null);
const transcriptBottom = ref<HTMLElement | null>(null);

function entryKey(entry: TranscriptDisplayEntry): string {
  return entry.kind === "message"
    ? `message:${entry.entry.message.id}`
    : `details-toggle:${entry.sectionKey}`;
}

function rootElement(): HTMLElement | null {
  return transcript.value;
}

function topElement(): HTMLElement | null {
  return transcriptTop.value;
}

function tailElement(): HTMLElement | null {
  return transcriptTail.value;
}

function bottomElement(): HTMLElement | null {
  return transcriptBottom.value;
}

defineExpose({
  rootElement,
  topElement,
  tailElement,
  bottomElement,
});
</script>

<template>
  <div class="transcript-shell">
    <div ref="transcript" class="transcript" tabindex="0" aria-label="Session transcript">
      <div ref="transcriptTop" class="transcript__top" aria-hidden="true" />
      <Virtualizer
        v-if="props.historyEntries.length > 0"
        class="transcript__history"
        :data="props.historyEntries"
        :keep-mounted="props.keptHistoryIndexes"
        :scroll-ref="transcript ?? undefined"
      >
        <template #default="{ item: displayEntry }">
          <div
            :key="entryKey(displayEntry)"
            :data-entry-key="entryKey(displayEntry)"
            class="transcript__item"
            :class="{
              'transcript__item--rewound':
                displayEntry.kind === 'message' && isRewound(displayEntry.entry.message),
            }"
          >
            <ChatMessage
              v-if="displayEntry.kind === 'message'"
              :message="displayEntry.entry.message"
              :tool-states-by-call-id="displayEntry.entry.toolStatesByCallId"
              :show-timestamp="displayEntry.showTimestamp"
              :allow-session-popovers="props.allowSessionPopovers"
            >
              <template v-if="displayEntry.detailsToggle" #assistant-actions>
                <TranscriptDetailsButton
                  :expanded="displayEntry.detailsToggle.expanded"
                  @toggle="emit('toggleDetails', displayEntry.detailsToggle.sectionKey)"
                />
              </template>
              <template
                v-if="
                  displayEntry.detailsToggle?.expanded &&
                  displayEntry.detailsToggle.rewind &&
                  canRewind(displayEntry.entry.message)
                "
                #reply-leading
              >
                <button
                  type="button"
                  class="message__reply-action transcript__rewind"
                  aria-haspopup="dialog"
                  @click="selectRewind(displayEntry.entry.message)"
                >
                  <Rewind :size="16" aria-hidden="true" />
                  Rewind to this reply
                </button>
              </template>
            </ChatMessage>
            <div v-else class="transcript__details-actions">
              <TranscriptDetailsButton
                :expanded="displayEntry.expanded"
                @toggle="emit('toggleDetails', displayEntry.sectionKey)"
              />
            </div>
          </div>
        </template>
      </Virtualizer>

      <div ref="transcriptTail" class="transcript__tail">
        <div
          v-for="displayEntry in props.tailEntries"
          :key="entryKey(displayEntry)"
          :data-entry-key="entryKey(displayEntry)"
          class="transcript__item"
          :class="{
            'transcript__item--rewound':
              displayEntry.kind === 'message' && isRewound(displayEntry.entry.message),
          }"
        >
          <ChatMessage
            v-if="displayEntry.kind === 'message'"
            :message="displayEntry.entry.message"
            :tool-states-by-call-id="displayEntry.entry.toolStatesByCallId"
            :show-timestamp="displayEntry.showTimestamp"
            :allow-session-popovers="props.allowSessionPopovers"
          >
            <template v-if="displayEntry.detailsToggle" #assistant-actions>
              <TranscriptDetailsButton
                :expanded="displayEntry.detailsToggle.expanded"
                @toggle="emit('toggleDetails', displayEntry.detailsToggle.sectionKey)"
              />
            </template>
            <template
              v-if="
                displayEntry.detailsToggle?.expanded &&
                displayEntry.detailsToggle.rewind &&
                canRewind(displayEntry.entry.message)
              "
              #reply-leading
            >
              <button
                type="button"
                class="message__reply-action transcript__rewind"
                aria-haspopup="dialog"
                @click="selectRewind(displayEntry.entry.message)"
              >
                <Rewind :size="16" aria-hidden="true" />
                Rewind to this reply
              </button>
            </template>
          </ChatMessage>
          <div v-else class="transcript__details-actions">
            <TranscriptDetailsButton
              :expanded="displayEntry.expanded"
              @toggle="emit('toggleDetails', displayEntry.sectionKey)"
            />
          </div>
        </div>
        <p v-if="props.runFailure" class="transcript__run-failure" role="alert">
          {{ props.runFailure }}
        </p>
        <RewindAction
          ref="rewindAction"
          :session="props.session"
          :enabled="Boolean(props.allowRewind)"
        />
        <div ref="transcriptBottom" class="transcript__bottom" aria-hidden="true" />
      </div>
    </div>

    <button
      v-if="props.isStreaming && !props.isPinnedToBottom"
      type="button"
      class="transcript__jump-btn"
      aria-label="Jump to latest"
      title="Jump to latest"
      @click="emit('jumpToLatest')"
    >
      <ArrowDown :size="18" />
    </button>
  </div>
</template>

<style scoped>
.transcript-shell {
  position: relative;
  min-height: 0;
}

.transcript {
  min-height: 0;
  min-width: 0;
  height: 100%;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-anchor: none;
  padding: 0.6rem calc(var(--safe-area-right) + 0.8rem) 0.2rem calc(var(--safe-area-left) + 0.8rem);
  background: var(--color-bg-app);
}

.transcript__rewind {
  margin-bottom: 0.45rem;
}

.transcript__run-failure {
  color: var(--color-error);
  margin: 0 0 0.8rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.transcript__history,
.transcript__tail {
  min-width: 0;
}

.transcript__item {
  min-width: 0;
  padding-bottom: 0.8rem;
}

.transcript__item--rewound {
  --rewind-decoration: "";
  opacity: 0.78;
}

.transcript__item--rewound :deep(.reply-actions) {
  translate: -1px 1px;
}

.transcript__item--rewound:not(:focus-within) :deep(a) {
  color: color-mix(in srgb, var(--color-link) 50%, var(--color-text));
}

.transcript__item--rewound:focus-within {
  opacity: 1;
}

.transcript__details-actions {
  display: flex;
  justify-content: flex-end;
}

.transcript__top,
.transcript__bottom {
  width: 100%;
  height: 1px;
}

.transcript__jump-btn {
  border: 1px solid color-mix(in srgb, var(--color-info) 30%, transparent);
  border-radius: 0.5rem;
  background: var(--color-bg-inline-code);
  color: var(--color-info);
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.18);
  transition:
    background 80ms ease,
    border-color 80ms ease,
    transform 120ms ease,
    color 80ms ease;
  position: absolute;
  left: 50%;
  bottom: 0.9rem;
  transform: translateX(-50%);
  z-index: 2;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

@media (hover: hover) {
  .transcript__jump-btn:hover {
    transform: translateX(-50%) translateY(-1px);
  }

  .transcript__jump-btn:hover {
    background: color-mix(in srgb, var(--color-bg-inline-code) 78%, var(--color-info));
  }
}

.transcript__jump-btn :deep(svg) {
  display: block;
}
</style>
