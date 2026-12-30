<script setup lang="ts">
import { imageViewerUrl } from "@/client/lib/file-preview";
import { Cog, FileDiff, PanelRightOpen } from "@lucide/vue";
import { computed, useId } from "vue";
import { marked } from "marked";
import { useCopyFeedback } from "@/client/lib/copy-feedback";
import { isEmojiOnly } from "@/client/lib/emoji-only";
import {
  ASSIGNMENT_NOTICE_PREFIX,
  BATTY_RUNTIME_NOTICE_CUSTOM_TYPE,
  STEERING_NOTICE_PREFIX,
} from "@/server/runtime-notices";
import AgentTurnDiffPopover from "@/client/components/AgentTurnDiffPopover.vue";
import AttachedFilesList from "@/client/components/AttachedFilesList.vue";
import CodeBlock from "@/client/components/CodeBlock.vue";
import MarkdownBlock from "@/client/components/MarkdownBlock.vue";
import MonitorBlock from "@/client/components/MonitorBlock.vue";
import ReplyActions from "@/client/components/ReplyActions.vue";
import SharedSitesList from "@/client/components/SharedSitesList.vue";
import SubagentSessionPopover from "@/client/components/SubagentSessionPopover.vue";
import ToolCallBlock from "@/client/components/ToolCallBlock.vue";
import TranscriptImage from "@/client/components/TranscriptImage.vue";
import { hasNoReplyText } from "@/shared/chat-only-context";
import type { ToolDisplayState } from "@/client/lib/transcript";
import type {
  MonitorEventData,
  SentFileDescriptor,
  SiteAttachmentDescriptor,
  UiContentBlock,
  UiMessage,
} from "@/shared/types";

type AssistantSegment = {
  kind: "reply" | "interim" | "plain";
  blocks: UiContentBlock[];
};

const { copied, markCopied } = useCopyFeedback();

const props = withDefaults(
  defineProps<{
    message: UiMessage;
    toolStatesByCallId?: Map<string, ToolDisplayState>;
    showTimestamp?: boolean;
    allowSessionPopovers?: boolean;
    canRewind?: boolean;
  }>(),
  {
    toolStatesByCallId: () => new Map(),
    showTimestamp: false,
    allowSessionPopovers: true,
  },
);
const emit = defineEmits<{ rewind: [] }>();

const emojiOnly = computed(() => {
  if (props.message.role !== "user" && props.message.role !== "assistant") return false;
  const texts = props.message.blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text);
  return (
    isEmojiOnly(texts.join("\n")) &&
    (props.message.role === "user" ||
      texts.every((text) => !marked.lexer(text).some((token) => token.type === "code")))
  );
});

function imageUrl(block: Extract<UiContentBlock, { type: "image" }>): string {
  return block.url && block.previewUrl
    ? imageViewerUrl(block, block.url)
    : (block.url ?? `data:${block.mimeType};base64,${block.data ?? ""}`);
}

function toolStateFor(toolCallId: string): ToolDisplayState | undefined {
  return props.toolStatesByCallId.get(toolCallId);
}

function isBubbleBlock(block: UiContentBlock): boolean {
  return block.type === "text" || block.type === "image";
}

function markdownForBlock(block: UiContentBlock): string | undefined {
  if (block.type === "text") {
    return block.text;
  }

  if (block.type === "image") {
    return `![${block.name ?? "Message attachment"}](${imageUrl(block)})`;
  }

  return undefined;
}

function showAssistantBlock(block: UiContentBlock): boolean {
  return block.type !== "text" || block.text.trim().length > 0;
}

const assistantSegments = computed<AssistantSegment[]>(() => {
  if (props.message.role !== "assistant") {
    return [];
  }

  const segments: AssistantSegment[] = [];
  const bubbleKind = props.message.turnPhase === "final" ? "reply" : "interim";
  const silent = !props.message.directDelivery && hasNoReplyText(props.message.blocks);

  for (const block of props.message.blocks.filter(showAssistantBlock)) {
    // Sentinel text is diagnostic; image replies retain their actions and details control.
    const kind = isBubbleBlock(block) && !(silent && block.type === "text") ? bubbleKind : "plain";
    const previousSegment = segments.at(-1);

    if (previousSegment?.kind === kind) {
      previousSegment.blocks.push(block);
    } else {
      segments.push({ kind, blocks: [block] });
    }
  }

  return segments;
});

function segmentKey(index: number): string {
  const kind = assistantSegments.value[index]!.kind;
  const ordinal = assistantSegments.value
    .slice(0, index)
    .filter((segment) => segment.kind === kind).length;
  return `${props.message.id}-${kind}-${ordinal}`;
}

const monitorEvent = computed<MonitorEventData | undefined>(() => {
  if (props.message.role !== "custom" || props.message.customType !== "batty.monitor") {
    return undefined;
  }
  const value = props.message.data?.monitor;
  return value && typeof value === "object" ? (value as MonitorEventData) : undefined;
});

const isRuntimeNotice = computed(
  () =>
    props.message.role === "custom" &&
    props.message.customType.startsWith(BATTY_RUNTIME_NOTICE_CUSTOM_TYPE),
);

const runtimeNoticeContent = computed(() => {
  if (!isRuntimeNotice.value || props.message.role !== "custom") {
    return undefined;
  }
  return props.message.data?.runtimeNotice as { text: string; markdown: string } | undefined;
});

const steeringPopoverId = `steering-sender-${useId()}`;
const steering = computed(() => {
  if (props.message.role !== "custom" || !props.message.steeringSender) return undefined;
  const sender = props.message.steeringSender;
  const name =
    sender.kind === "agent"
      ? (sender.name ?? `Agent ${sender.sessionId}`)
      : (sender.name ?? "Batty");
  const message = props.message;
  const labels = {
    assignment: "Assignment",
    resumed: "Resumed",
    queued: "Queued",
    report: "Report",
    result: "Result",
  } as const;
  const kind = message.transferKind;
  const prefix = kind ? ASSIGNMENT_NOTICE_PREFIX : STEERING_NOTICE_PREFIX;
  const markdown = runtimeNoticeContent.value?.markdown;
  let body = message.text;
  if (body.startsWith(prefix)) body = body.slice(prefix.length);
  if (kind === "report" || kind === "result") {
    const [heading, ...lines] = body.split("\n");
    if (heading?.startsWith("[subagent ") && heading.endsWith(` ${kind}]`)) body = lines.join("\n");
  }
  return {
    name,
    label: kind ? labels[kind] : "Steering",
    sessionId: sender.kind === "peer" ? undefined : sender.sessionId,
    body,
    markdown,
  };
});

const cronNoticeDetails = computed(() => {
  if (props.message.role !== "custom") {
    return undefined;
  }
  const cron = props.message.data?.cron;
  if (!cron || typeof cron !== "object") {
    return undefined;
  }
  const details = cron as Record<string, unknown>;
  return typeof details.sessionId === "string"
    ? {
        sessionId: details.sessionId,
        title: typeof details.title === "string" ? details.title : undefined,
        runId: typeof details.runId === "string" ? details.runId : props.message.id,
      }
    : undefined;
});

const cronNoticePopoverId = computed(() => {
  if (!cronNoticeDetails.value) {
    return undefined;
  }
  return `cron-notice-popover-${cronNoticeDetails.value.runId.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
});

const assistantErrorText = computed(() => {
  if (props.message.role !== "assistant") {
    return undefined;
  }

  const errorMessage = props.message.errorMessage?.trim();
  if (errorMessage) {
    return errorMessage;
  }

  return props.message.stopReason === "error" ? "Request failed." : undefined;
});

const assistantHasError = computed(
  () => props.message.role === "assistant" && typeof assistantErrorText.value === "string",
);

const replySegmentIndex = computed(() =>
  assistantSegments.value.findIndex((segment) => segment.kind === "reply"),
);

const lastAttachmentSegmentIndex = computed(() =>
  assistantSegments.value.findLastIndex((segment) => segment.kind !== "plain"),
);

const hasAssistantReplySegment = computed(() => replySegmentIndex.value >= 0);

const showAssistantErrorBubble = computed(
  () => props.message.role === "assistant" && !!assistantErrorText.value,
);

const messageTimestampLabel = computed(() => {
  const timestamp = props.message.timestamp;
  const date = new Date(timestamp);
  const now = new Date();
  const locales = navigator.languages.length > 0 ? navigator.languages : navigator.language;
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isToday) {
    return date.toLocaleTimeString(locales, { hour: "2-digit", minute: "2-digit" });
  }

  return date.toLocaleString(locales, { dateStyle: "medium", timeStyle: "short" });
});

const noticePresentation = computed(() =>
  isRuntimeNotice.value && props.message.role === "custom"
    ? (props.message.data?.runtimePresentation as
        | {
            sentFiles?: SentFileDescriptor[];
            sites?: SiteAttachmentDescriptor[];
            fileChanges?: import("@/shared/types").AgentTurnFileChange[];
          }
        | undefined)
    : undefined,
);

const attachedFiles = computed<SentFileDescriptor[]>(() => {
  if (props.message.role === "assistant") return props.message.sentFiles ?? [];
  const selected = noticePresentation.value?.sentFiles ?? [];
  if (!isRuntimeNotice.value || props.message.role !== "custom") return selected;
  const inputs = (props.message.data?.inputFiles as SentFileDescriptor[] | undefined) ?? [];
  return [...new Map([...inputs, ...selected].map((file) => [file.id, file])).values()];
});
const sharedSites = computed<SiteAttachmentDescriptor[]>(() =>
  props.message.role === "assistant"
    ? (props.message.sites ?? [])
    : props.message.role === "user"
      ? (props.message.sites ?? [])
      : (noticePresentation.value?.sites ?? []),
);
const fileChanges = computed(() =>
  props.message.role === "assistant"
    ? (props.message.fileChanges ?? [])
    : (noticePresentation.value?.fileChanges ?? []),
);
const hasReplyAttachments = computed(
  () =>
    attachedFiles.value.length > 0 || sharedSites.value.length > 0 || fileChanges.value.length > 0,
);
const diffPopoverId = computed(
  () => `agent-turn-diff-${props.message.id.replace(/[^a-zA-Z0-9_-]+/g, "-")}`,
);

const assistantMarkdown = computed(() => {
  if (props.message.role !== "assistant") {
    return "";
  }

  const markdown = props.message.blocks
    .filter(showAssistantBlock)
    .map(markdownForBlock)
    .filter((block): block is string => typeof block === "string" && block.length > 0)
    .join("\n\n");

  const attachmentMarkdown = attachedFiles.value
    .map((file) => `[${file.name}](${file.downloadUrl})`)
    .join("\n");

  const siteMarkdown = sharedSites.value.map((site) => `[${site.name}](${site.url})`).join("\n");
  const errorMarkdown = assistantErrorText.value;

  return [markdown, attachmentMarkdown, siteMarkdown, errorMarkdown]
    .filter((section): section is string => typeof section === "string" && section.length > 0)
    .join("\n\n");
});

async function copyAssistantMarkdown(): Promise<void> {
  await navigator.clipboard.writeText(assistantMarkdown.value);
  markCopied();
}
</script>

<template>
  <div v-if="props.message.role === 'user' && props.showTimestamp" class="message__timestamp">
    {{ messageTimestampLabel }}
  </div>

  <article :class="['message', `message--${props.message.role}`]">
    <div v-if="props.message.role === 'bashExecution'" class="message__body">
      <CodeBlock :code="`$ ${props.message.command}\n${props.message.output}`" language="bash" />
    </div>

    <div v-else-if="props.message.role === 'custom'" class="message__body">
      <MonitorBlock v-if="monitorEvent" :text="props.message.text" :event="monitorEvent" />
      <div v-else class="message__system-bubble">
        <span class="message__system-icon" aria-hidden="true">
          <Cog :size="16" />
        </span>
        <div class="message__text">
          <template v-if="steering">
            <div class="message__notice-actions message__steering-header">
              <span>{{ steering.label }} from</span>
              <button
                v-if="props.allowSessionPopovers && steering.sessionId"
                type="button"
                class="message__notice-btn"
                :popovertarget="steeringPopoverId"
                :aria-label="`Open session: ${steering.name}`"
                :title="steering.name"
              >
                <PanelRightOpen :size="14" aria-hidden="true" />
                <span class="message__notice-label">{{ steering.name }}</span>
              </button>
              <strong v-else>{{ steering.name }}</strong>
              <SubagentSessionPopover
                v-if="props.allowSessionPopovers && steering.sessionId"
                :popover-id="steeringPopoverId"
                :header-title="steering.name"
                :session-id="steering.sessionId"
              />
            </div>
            <MarkdownBlock
              v-if="steering.markdown !== undefined"
              class="message__runtime-markdown"
              :text="steering.markdown"
            />
            <div v-else class="message__notice-text">{{ steering.body }}</div>
          </template>
          <template v-else-if="isRuntimeNotice">
            <div class="message__notice-text">
              {{ runtimeNoticeContent?.text ?? props.message.text }}
            </div>
            <MarkdownBlock
              v-if="runtimeNoticeContent"
              class="message__runtime-markdown"
              :text="runtimeNoticeContent.markdown"
            />
          </template>
          <template v-else>{{ props.message.text }}</template>
          <div v-if="hasReplyAttachments" class="message__attachments">
            <AttachedFilesList
              v-if="attachedFiles.length"
              class="message__notice-files"
              :files="attachedFiles"
            />
            <SharedSitesList
              v-if="sharedSites.length"
              class="message__notice-sites"
              :sites="sharedSites"
              :id-prefix="props.message.id"
            />
            <button
              v-if="fileChanges.length"
              type="button"
              class="message__diff-button"
              :popovertarget="diffPopoverId"
            >
              <FileDiff :size="16" />
              View changes
              <span class="message__diff-count">{{ fileChanges.length }}</span>
            </button>
            <AgentTurnDiffPopover
              v-if="fileChanges.length"
              :popover-id="diffPopoverId"
              :files="fileChanges"
            />
          </div>
          <div
            v-if="props.allowSessionPopovers && cronNoticeDetails && cronNoticePopoverId"
            class="message__notice-actions"
          >
            <button type="button" class="message__notice-btn" :popovertarget="cronNoticePopoverId">
              <PanelRightOpen :size="14" />
              Open cron session
            </button>
            <SubagentSessionPopover
              :popover-id="cronNoticePopoverId"
              :header-title="cronNoticeDetails.title ?? 'Cron run'"
              :session-id="cronNoticeDetails.sessionId"
            />
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="props.message.role === 'toolResult'" class="message__body">
      <ToolCallBlock
        :name="props.message.toolName"
        :arguments="{}"
        :tool-call-id="props.message.toolCallId"
        :result-blocks="props.message.blocks"
        :result-details="props.message.details"
        :status="props.message.isError ? 'error' : 'success'"
        :allow-session-popovers="props.allowSessionPopovers"
      />
    </div>

    <div v-else-if="props.message.role === 'assistant'" class="message__body">
      <div v-if="props.message.stopReason === 'aborted'" class="message__timestamp">
        Interrupted response
      </div>
      <template
        v-for="(segment, segmentIndex) in assistantSegments"
        :key="segmentKey(segmentIndex)"
      >
        <div
          v-if="segmentIndex === replySegmentIndex && props.showTimestamp"
          class="message__timestamp"
        >
          {{ messageTimestampLabel }}
        </div>
        <div
          :class="[
            'message__segment',
            {
              'message__segment--bubble': segment.kind !== 'plain',
              'message__segment--error': segment.kind === 'reply' && assistantHasError,
            },
          ]"
        >
          <ReplyActions
            v-if="segmentIndex === replySegmentIndex"
            :copied="copied"
            :can-rewind="props.canRewind"
            @copy="copyAssistantMarkdown"
            @rewind="emit('rewind')"
          >
            <slot name="assistant-actions" />
          </ReplyActions>

          <template
            v-for="(block, blockIndex) in segment.blocks"
            :key="`${segmentIndex}-${blockIndex}`"
          >
            <MarkdownBlock
              v-if="block.type === 'text'"
              :class="{ 'message__emoji-only': emojiOnly }"
              :text="block.text"
            />
            <TranscriptImage
              v-else-if="block.type === 'image'"
              :src="block.previewUrl ?? imageUrl(block)"
              :original-url="imageUrl(block)"
              :alt="block.name ?? 'Message attachment'"
            />
            <MarkdownBlock
              v-else-if="block.type === 'thinking'"
              :text="block.thinking"
              variant="thinking"
            />
            <ToolCallBlock
              v-else-if="block.type === 'toolCall'"
              :name="block.name"
              :arguments="block.arguments"
              :tool-call-id="block.id"
              :result-blocks="toolStateFor(block.id)?.resultBlocks ?? []"
              :result-details="toolStateFor(block.id)?.resultDetails"
              :status="toolStateFor(block.id)?.status"
              :allow-session-popovers="props.allowSessionPopovers"
            />
          </template>

          <div
            v-if="hasReplyAttachments && segmentIndex === lastAttachmentSegmentIndex"
            class="message__attachments"
          >
            <AttachedFilesList v-if="attachedFiles.length > 0" :files="attachedFiles" />
            <SharedSitesList
              v-if="sharedSites.length > 0"
              :sites="sharedSites"
              :id-prefix="props.message.id"
            />
            <button
              v-if="fileChanges.length > 0"
              type="button"
              class="message__diff-button"
              :popovertarget="diffPopoverId"
            >
              <FileDiff :size="16" />
              View changes
              <span class="message__diff-count">{{ fileChanges.length }}</span>
            </button>
            <AgentTurnDiffPopover
              v-if="fileChanges.length > 0"
              :popover-id="diffPopoverId"
              :files="fileChanges"
            />
          </div>
        </div>
      </template>

      <div
        v-if="hasReplyAttachments && lastAttachmentSegmentIndex < 0"
        class="message__segment message__segment--bubble message__attachments"
      >
        <ReplyActions
          :copied="copied"
          :can-rewind="props.canRewind"
          @copy="copyAssistantMarkdown"
          @rewind="emit('rewind')"
        >
          <slot name="assistant-actions" />
        </ReplyActions>
        <AttachedFilesList v-if="attachedFiles.length > 0" :files="attachedFiles" />
        <SharedSitesList
          v-if="sharedSites.length > 0"
          :sites="sharedSites"
          :id-prefix="props.message.id"
        />
        <button
          v-if="fileChanges.length > 0"
          type="button"
          class="message__diff-button"
          :popovertarget="diffPopoverId"
        >
          <FileDiff :size="16" />
          View changes
          <span class="message__diff-count">{{ fileChanges.length }}</span>
        </button>
        <AgentTurnDiffPopover
          v-if="fileChanges.length > 0"
          :popover-id="diffPopoverId"
          :files="fileChanges"
        />
      </div>

      <template v-if="showAssistantErrorBubble && assistantErrorText">
        <div v-if="props.showTimestamp" class="message__timestamp">{{ messageTimestampLabel }}</div>
        <div class="message__segment message__segment--bubble message__segment--error">
          <ReplyActions
            v-if="!hasReplyAttachments && !hasAssistantReplySegment"
            :copied="copied"
            @copy="copyAssistantMarkdown"
          >
            <slot name="assistant-actions" />
          </ReplyActions>
          <div class="message__text">{{ assistantErrorText }}</div>
        </div>
      </template>
    </div>

    <div v-else class="message__body">
      <template
        v-for="(block, index) in props.message.blocks"
        :key="`${props.message.id}-${index}`"
      >
        <div
          v-if="block.type === 'text'"
          :class="['message__text', { 'message__emoji-only': emojiOnly }]"
        >
          {{ block.text }}
        </div>
        <TranscriptImage
          v-else-if="block.type === 'image'"
          :src="block.previewUrl ?? imageUrl(block)"
          :original-url="imageUrl(block)"
          :alt="block.name ?? 'Message attachment'"
        />
        <AttachedFilesList
          v-else-if="block.type === 'attachment'"
          :files="[block.file]"
          :preview-media="false"
          compact
        />
        <MarkdownBlock
          v-else-if="block.type === 'thinking'"
          :text="block.thinking"
          variant="thinking"
        />
        <ToolCallBlock
          v-else-if="block.type === 'toolCall'"
          :name="block.name"
          :arguments="block.arguments"
          :tool-call-id="block.id"
          :result-blocks="toolStateFor(block.id)?.resultBlocks ?? []"
          :result-details="toolStateFor(block.id)?.resultDetails"
          :status="toolStateFor(block.id)?.status"
          :allow-session-popovers="props.allowSessionPopovers"
        />
      </template>
      <SharedSitesList
        v-if="sharedSites.length"
        :sites="sharedSites"
        :id-prefix="props.message.id"
      />
    </div>
  </article>
</template>

<style scoped>
.message {
  position: relative;
  display: grid;
  min-width: 0;
}

.message::before,
.message__segment--bubble::before {
  content: "";
  position: absolute;
  inset: 0;
  background: var(--message-bg, transparent);
  border-radius: inherit;
  z-index: 0;
  pointer-events: none;
}

.message > *,
.message__segment--bubble > :not(.reply-actions) {
  position: relative;
  z-index: 1;
}

.message--toolResult,
.message--bashExecution,
.message--custom {
  padding: 0;
  background: transparent;
}

.message--user {
  --message-bg: var(--color-user-bg);
  padding: 0.5rem 0 0.5rem 0.65rem;
  border-radius: 0.5rem 0 0 0.5rem;
  color: var(--color-user-text);
  margin-left: auto;
  font-family:
    "JetBrains Mono", "SFMono-Regular", ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 0.92em;
}

.message__timestamp {
  justify-self: stretch;
  margin: 0.05rem 0 0.35rem;
  color: color-mix(in srgb, var(--color-text-subtle) 88%, var(--color-text));
  font-family:
    "Source Sans 3", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 0.82rem;
  font-weight: 600;
  line-height: 1.1;
  text-align: center;
}

.message__body {
  display: grid;
  gap: 0.45rem;
  min-width: 0;
}

.message__segment {
  display: grid;
  gap: 0.45rem;
  min-width: 0;
}

.message--user::before,
.message--user::after {
  right: calc(-1 * (var(--safe-area-right) + 0.8rem));
}

.message__segment--bubble {
  --message-bg: var(--color-bg-panel);
  display: flow-root;
  position: relative;
  padding: 0.5rem 0.65rem 0.5rem 0;
  border-radius: 0 0.5rem 0.5rem 0;
  color: var(--color-text);
}

.message__segment--bubble::before,
.message__segment--bubble::after {
  left: calc(-1 * (var(--safe-area-left) + 0.8rem));
}

.message__segment--error {
  --message-bg: var(--color-error-soft);
  color: var(--color-error);
}

.message__system-bubble,
.message :deep(.tool-call) {
  position: relative;
}

.message--user::after,
.message__segment--bubble::after,
.message__system-bubble::after,
.message--bashExecution::after,
.message :deep(.tool-call::after) {
  --rewind-dash: var(--rewind-ink, var(--color-text-muted)) 0 6px, transparent 6px 9px;
  --rewind-horizontal: repeating-linear-gradient(
    var(--rewind-direction, to right),
    var(--rewind-dash)
  );
  --rewind-vertical: repeating-linear-gradient(var(--rewind-dash));
  content: var(--rewind-decoration, none);
  position: absolute;
  top: 0;
  bottom: 0;
  border: 1px solid transparent;
  border-left-width: var(--rewind-left, 1px);
  border-right-width: var(--rewind-right, 1px);
  border-radius: inherit;
  background:
    var(--rewind-horizontal) top / 100% 0.5rem,
    var(--rewind-horizontal) bottom / 100% 0.5rem,
    var(--rewind-vertical) left / 0.5rem 100%,
    var(--rewind-vertical) right / 0.5rem 100%;
  background-repeat: no-repeat;
  background-origin: border-box;
  mask:
    linear-gradient(black 0 0) content-box,
    linear-gradient(black 0 0);
  mask-composite: exclude;
  pointer-events: none;
  z-index: 0;
}

.message--user::after {
  --rewind-ink: var(--color-link);
  --rewind-right: 0;
  left: 0;
}

.message__segment--bubble::after {
  --rewind-direction: to left;
  --rewind-left: 0;
  right: 0;
}

.message__system-bubble::after,
.message--bashExecution::after,
.message :deep(.tool-call::after) {
  left: 0;
  right: 0;
}

.message__segment--error::after {
  --rewind-ink: var(--color-error);
}

.message__system-bubble::after,
.message :deep(.tool-call::after) {
  --rewind-ink: var(--color-info);
}

.message :deep(.tool-call::after) {
  --rewind-left: 0;
  --rewind-right: 0;
}

.message__text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.5;
}

.message__emoji-only {
  font-size: 1.6em;
  line-height: 1.35;
}

.message__system-bubble {
  --color-bg-inline-code: color-mix(in srgb, var(--color-info-soft) 90%, var(--color-info));
  display: inline-flex;
  align-items: flex-start;
  gap: 0.55rem;
  min-width: 0;
  max-width: 100%;
  padding: 0.5rem 0.65rem;
  border-radius: 0.5rem;
  background: var(--color-info-soft);
  color: var(--color-info);
}

.message__system-bubble > .message__text {
  min-width: 0;
}

.message__steering-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 0.4rem;
}

.message__steering-header .message__notice-btn {
  flex-shrink: 1;
  max-width: 100%;
}

.message__notice-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.message__notice-text {
  font-family: var(--font-family-mono);
  font-size: 0.92em;
}

.message__notice-text:has(+ .markdown-body) {
  margin-bottom: 0.55rem;
}

.message__runtime-markdown {
  --color-code-bg: var(--color-bg-inline-code);
  --color-code-border: color-mix(in srgb, var(--color-info-soft) 75%, var(--color-info));
}

.message__system-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-top: 0.12rem;
}

.message__system-icon :deep(svg) {
  display: block;
}

.message__notice-files {
  --attached-file-action-color: color-mix(in oklch, var(--color-info) 75%, var(--color-text));
}

.message__notice-files :deep(.attached-files__card),
.message__notice-sites :deep(.shared-sites__card),
.message__notice-sites :deep(.shared-sites__open) {
  border-color: color-mix(in srgb, currentColor 25%, transparent);
  background: var(--color-bg-inline-code);
  color: inherit;
}

.message__notice-files :deep(.attached-files__preview),
.message__notice-files :deep(.transcript-image) {
  background: var(--color-bg-inline-code);
}

.message__notice-files :deep(.attached-files__facts),
.message__notice-files :deep(.transcript-image__error),
.message__notice-sites :deep(.shared-sites__meta span) {
  color: inherit;
}

.message__notice-actions {
  margin-top: 0.45rem;
}

.message__attachments {
  display: grid;
  clear: both;
  gap: 0.6rem;
  margin-top: 0.5rem;
}

.message__segment.message__attachments {
  display: flow-root;
  margin-top: 0;
}

.message__segment.message__attachments > :not(.reply-actions) {
  margin-top: 0.6rem;
}

.message__diff-button,
.message__notice-btn {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.42rem 0.65rem;
  min-width: 44px;
  min-height: 44px;
  border: 1px solid color-mix(in srgb, currentColor 25%, transparent);
  border-radius: 0.5rem;
  background: var(--color-bg-inline-code);
  color: inherit;
  font-family: inherit;
  cursor: pointer;
}

.message__diff-count {
  min-width: 1.35rem;
  padding: 0.05rem 0.35rem;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 10%, transparent);
  color: inherit;
  font-size: 0.78rem;
  text-align: center;
}

.message__diff-button:focus-visible,
.message__notice-btn:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

@media (hover: hover) {
  .message__diff-button:hover,
  .message__notice-btn:hover,
  .message__notice-sites :deep(.shared-sites__open:hover) {
    background: color-mix(in srgb, var(--color-bg-inline-code) 90%, currentColor);
  }
}
</style>
