import type { SessionState, UiContentBlock, UiMessage } from "@/shared/types";

export const NO_REPLY_SENTINEL = "NO_REPLY";

export type NotificationSession = Pick<
  SessionState,
  "messages" | "sessionId" | "isSubagentSession" | "isCronSession"
> & { workspaceId?: string };

const MAX_NOTIFICATION_BODY_LENGTH = 180;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeNotificationText(value: string): string {
  return value
    .split("\n")
    .map((line) => normalizeWhitespace(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function markdownToNotificationText(value: string): string {
  return normalizeNotificationText(
    value
      .replace(/```(?:[^\n`]*)\n([\s\S]*?)```/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^>\s?/gm, "")
      .replace(/^[-*+]\s+/gm, "• ")
      .replace(/^(\d+)\.\s+/gm, "$1. ")
      .replace(/^---+$/gm, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/(^|[^*])\*([^*]+)\*(?=[^*]|$)/g, "$1$2")
      .replace(/(^|[^_])_([^_]+)_(?=[^_]|$)/g, "$1$2"),
  );
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function textFromBlocks(blocks: UiContentBlock[]): string {
  return normalizeNotificationText(
    blocks
      .filter((block): block is Extract<UiContentBlock, { type: "text" }> => block.type === "text")
      .map((block) => markdownToNotificationText(block.text))
      .filter(Boolean)
      .join("\n\n"),
  );
}

export function latestAssistantMessage(
  session: Pick<NotificationSession, "messages">,
): Extract<UiMessage, { role: "assistant" }> | undefined {
  return session.messages.findLast((message) => message.role === "assistant");
}

export function assistantNotificationText(
  assistant: Pick<Extract<UiMessage, { role: "assistant" }>, "blocks"> | undefined,
): string {
  return assistant ? textFromBlocks(assistant.blocks) : "";
}

export function suppressAgentCompletionNotification(session: NotificationSession): boolean {
  if (session.isSubagentSession || session.isCronSession) {
    return true;
  }

  if (latestAssistantMessage(session)?.stopReason === "toolUse") {
    return true;
  }

  const latestMessage = session.messages.at(-1);
  if (latestMessage?.role !== "assistant") {
    return false;
  }

  const text = assistantNotificationText(latestMessage);
  return text === NO_REPLY_SENTINEL || (!text && !latestMessage.errorMessage?.trim());
}

export { markdownToNotificationText };

export interface AgentCompletionNotificationContent {
  title: string;
  body: string;
  tag: string;
}

export function buildAgentCompletionNotificationContent(
  session: NotificationSession,
  assistantName: string,
): AgentCompletionNotificationContent {
  const assistant = latestAssistantMessage(session);
  const assistantText = assistantNotificationText(assistant);
  const body = truncate(
    assistantText || assistant?.errorMessage || "",
    MAX_NOTIFICATION_BODY_LENGTH,
  );

  return {
    title: assistantName,
    body,
    tag: `session-complete:${session.sessionId}`,
  };
}
