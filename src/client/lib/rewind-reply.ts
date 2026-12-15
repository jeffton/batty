import { isRewindReply } from "@/shared/rewind";
import type { SessionState, UiMessage } from "@/shared/types";

function canonicalId(message: UiMessage): number | undefined {
  if (!/^[1-9]\d*$/.test(message.id)) return;
  const id = Number(message.id);
  return Number.isSafeInteger(id) ? id : undefined;
}
function active(message: UiMessage, session: SessionState): boolean {
  const id = canonicalId(message);
  return (
    id !== undefined &&
    !(session.rewoundRanges ?? []).some((range) => range.after < id && id <= range.through)
  );
}
export function rewindableReplies(
  session: SessionState | undefined,
  enabled: boolean,
): (message: UiMessage) => boolean {
  if (
    !enabled ||
    !session ||
    session.isStreaming ||
    session.isCompacting ||
    session.pendingMessageCount ||
    session.hasMoreRecentMessages
  )
    return () => false;
  const last = session.messages.findLast(
    (message) => active(message, session) && (message.role === "user" || isRewindReply(message)),
  );
  const latest = last ? Number(last.id) : 0;
  return (message) =>
    active(message, session) && isRewindReply(message) && Number(message.id) < latest;
}
