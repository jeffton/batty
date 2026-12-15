import type { UiMessage } from "@/shared/types";
import { BATTY_RUNTIME_NOTICE_CUSTOM_TYPE } from "@/server/runtime-notices";
import { easyModeMessage } from "@/client/lib/easy-mode";
import { hasMessageAttachments, type TranscriptMessageView } from "@/client/lib/transcript";
import {
  hasNoReplyText,
  isTranscriptDetailsBlock,
  isTranscriptDetailsMessageRole,
} from "@/shared/chat-only-context";

interface DetailsToggle {
  sectionKey: string;
  expanded: boolean;
  rewind?: boolean;
}

export type TranscriptDisplayEntry =
  | {
      kind: "message";
      entry: TranscriptMessageView;
      showTimestamp: boolean;
      detailsToggle?: DetailsToggle;
    }
  | ({ kind: "details-toggle" } & DetailsToggle);

export interface TranscriptDisplayResult {
  entries: TranscriptDisplayEntry[];
}

interface TranscriptSection {
  key: string;
  indices: number[];
  independent?: boolean;
}

function transcriptSections(entries: TranscriptMessageView[]): TranscriptSection[] {
  const sections: TranscriptSection[] = [];
  let current: TranscriptSection | undefined;
  let hasReply = false;
  entries.forEach((entry, index) => {
    // Direct deliveries are independent outputs, even when inserted in the
    // middle of another run. They neither own nor interrupt that run's details.
    if (entry.message.role === "assistant" && entry.message.directDelivery) {
      sections.push({ key: `turn:${entry.message.id}`, indices: [index], independent: true });
      return;
    }
    // Runtime inputs during a tool round continue that work. After a reply,
    // a notice starts independent work.
    if (
      !current ||
      entry.message.role === "user" ||
      (entry.message.role === "custom" && hasReply)
    ) {
      current = { key: `turn:${entry.message.id}`, indices: [] };
      sections.push(current);
      hasReply = false;
    }
    current.indices.push(index);
    if (hasAssistantReply(collapsedMessage(entry))) hasReply = true;
  });
  return sections;
}

function collapsedMessage(entry: TranscriptMessageView): TranscriptMessageView | undefined {
  const original = entry.message;
  if (original.role === "assistant" && original.directDelivery) return entry;
  const source =
    original.role === "assistant" && hasNoReplyText(original.blocks)
      ? { ...original, blocks: original.blocks.filter((block) => block.type !== "text") }
      : original;
  const message = easyModeMessage(source);
  return message ? { ...entry, message } : undefined;
}

function hasExpandableDetails(entry: TranscriptMessageView): boolean {
  const message = entry.message;
  if (isTranscriptDetailsMessageRole(message.role)) return true;
  if (message.role === "assistant") {
    if (message.directDelivery) return false;
    if (hasNoReplyText(message.blocks)) return true;
  }

  return (
    "blocks" in message &&
    message.blocks.some(
      (block) =>
        isTranscriptDetailsBlock(block) &&
        (block.type !== "thinking" || block.thinking.trim().length > 0),
    )
  );
}

function hidesExpandableDetails(
  original: TranscriptMessageView,
  collapsed: TranscriptMessageView | undefined,
): boolean {
  if (!hasExpandableDetails(original)) {
    return false;
  }

  if (!collapsed) {
    return true;
  }

  const originalMessage = original.message;
  const collapsedMessage = collapsed.message;
  if (!("blocks" in originalMessage) || !("blocks" in collapsedMessage)) {
    return false;
  }

  return originalMessage.blocks.some(
    (block) =>
      (isTranscriptDetailsBlock(block) ||
        (originalMessage.role === "assistant" &&
          hasNoReplyText(originalMessage.blocks) &&
          block.type === "text")) &&
      !collapsedMessage.blocks.includes(block),
  );
}

function entryId(entry: TranscriptMessageView | undefined): string {
  return entry?.message.id ?? "";
}

function detailsToggle(section: TranscriptSection, expanded: boolean): DetailsToggle {
  return {
    sectionKey: section.key,
    expanded,
  };
}

function hasAssistantReply(entry: TranscriptMessageView | undefined): boolean {
  if (!entry || entry.message.role !== "assistant") {
    return false;
  }

  if (
    entry.message.stopReason === "error" ||
    entry.message.errorMessage?.trim() ||
    hasMessageAttachments(entry.message)
  ) {
    return true;
  }

  if (entry.message.turnPhase !== "final") {
    return false;
  }

  return entry.message.blocks.some((block) => block.type === "text" || block.type === "image");
}

export function buildTranscriptDisplayEntries(
  entries: TranscriptMessageView[],
  options: {
    alwaysShowDetails?: boolean;
    openDetailsSectionKey?: string | null;
    isStreaming?: boolean;
    canRewindReply?: (message: UiMessage) => boolean;
  } = {},
): TranscriptDisplayResult {
  const deliveryDetails = (entry: TranscriptMessageView): TranscriptMessageView | undefined => {
    const message = entry.message;
    if (message.role !== "assistant" || message.directDelivery?.kind !== "cron") return undefined;
    const { kind: _kind, ...cron } = message.directDelivery;
    return {
      message: {
        id: `${message.id}:delivery`,
        role: "custom",
        timestamp: message.timestamp,
        customType: `${BATTY_RUNTIME_NOTICE_CUSTOM_TYPE}:cron`,
        text: `Cron ${cron.sessionId} result`,
        data: { cron },
      },
      toolStatesByCallId: new Map(),
    };
  };

  if (options.alwaysShowDetails) {
    return {
      entries: entries.flatMap((entry) => {
        const details = deliveryDetails(entry);
        return (details ? [details, entry] : [entry]).map((entry) => ({
          kind: "message" as const,
          entry,
          showTimestamp: false,
          ...(options.canRewindReply?.(entry.message)
            ? {
                detailsToggle: {
                  sectionKey: `reply:${entry.message.id}`,
                  expanded: options.openDetailsSectionKey === `reply:${entry.message.id}`,
                  rewind: true,
                },
              }
            : {}),
        }));
      }),
    };
  }

  const sections = transcriptSections(entries);
  const latestSectionKey = options.isStreaming
    ? sections.findLast((section) => !section.independent)?.key
    : undefined;
  const displayEntries: { order: number; entry: TranscriptDisplayEntry }[] = [];

  for (const section of sections) {
    const isRunning = section.key === latestSectionKey;
    const sectionEntries = section.indices.map((index) => entries[index]!);
    const directDetails = deliveryDetails(sectionEntries[0]!);
    // A durable run can persist an aborted generation before resuming after a
    // server restart. Keep that original in details, not as a second answer.
    // Task identity is required: unrelated replies must never supersede it.
    const resumedAbortIds = new Set(
      sectionEntries.flatMap((entry, index) => {
        const message = entry.message;
        if (
          message.role !== "assistant" ||
          message.stopReason !== "aborted" ||
          message.errorMessage ||
          hasMessageAttachments(message) ||
          !message.runTaskId
        )
          return [];
        const resumed = sectionEntries
          .slice(index + 1)
          .some(
            ({ message: next }) =>
              next.role === "assistant" &&
              next.runTaskId === message.runTaskId &&
              next.stopReason === "stop" &&
              next.turnPhase === "final" &&
              !next.errorMessage,
          );
        return resumed ? [message.id] : [];
      }),
    );
    const collapsedEntries = sectionEntries.map((entry) =>
      resumedAbortIds.has(entry.message.id) ? undefined : collapsedMessage(entry),
    );
    const lastReplyIndex = collapsedEntries.findLastIndex(hasAssistantReply);
    const selectedReply = sectionEntries.find(
      (entry) =>
        `reply:${entry.message.id}` === options.openDetailsSectionKey &&
        options.canRewindReply?.(entry.message),
    );
    const isExpanded =
      isRunning || section.key === options.openDetailsSectionKey || Boolean(selectedReply);
    const items = sectionEntries.map((entry, index) => {
      const collapsed = collapsedEntries[index];
      return {
        visibleEntry: isExpanded ? entry : collapsed,
        hidesDetails:
          resumedAbortIds.has(entry.message.id) || hidesExpandableDetails(entry, collapsed),
      };
    });
    const canToggle = !isRunning && (!!directDetails || items.some((item) => item.hidesDetails));

    if (isExpanded && directDetails) {
      displayEntries.push({
        order: section.indices[0]! - 0.5,
        entry: { kind: "message", entry: directDetails, showTimestamp: false },
      });
    }

    items.forEach((item, index) => {
      const replyKey = `reply:${entryId(item.visibleEntry)}`;
      const rewindable = item.visibleEntry && options.canRewindReply?.(item.visibleEntry.message);
      const toggle = rewindable
        ? {
            sectionKey: replyKey,
            expanded: options.openDetailsSectionKey === replyKey,
            rewind: true,
          }
        : canToggle && index === lastReplyIndex
          ? detailsToggle(section, isExpanded)
          : undefined;

      if (item.visibleEntry) {
        displayEntries.push({
          order: section.indices[index]!,
          entry: {
            kind: "message",
            entry: item.visibleEntry,
            showTimestamp: false,
            ...(toggle ? { detailsToggle: toggle } : {}),
          },
        });
      }
    });
    if (canToggle && lastReplyIndex < 0) {
      displayEntries.push({
        order: section.indices.at(-1)! + 0.5,
        entry: { kind: "details-toggle", ...detailsToggle(section, isExpanded) },
      });
    }
  }

  return {
    entries: displayEntries.sort((a, b) => a.order - b.order).map(({ entry }) => entry),
  };
}
