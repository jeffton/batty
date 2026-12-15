import { hasNoReplyText } from "./chat-only-context";
import type { UiAssistantMessage, UiMessage } from "./types";

export function isRewindReply(message: UiMessage): message is UiAssistantMessage {
  if (
    message.role !== "assistant" ||
    message.directDelivery ||
    message.turnPhase !== "final" ||
    (message.stopReason !== "stop" && message.stopReason !== "length") ||
    message.errorMessage
  )
    return false;
  return Boolean(
    message.sentFiles?.length ||
    message.sites?.length ||
    message.fileChanges?.length ||
    message.blocks.some((block) => block.type === "image") ||
    (!hasNoReplyText(message.blocks) &&
      message.blocks.some((block) => block.type === "text" && block.text.trim())),
  );
}
