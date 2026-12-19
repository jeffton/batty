import type { EntryRecord } from "@earendil-works/pi-durable";
import { NO_REPLY_SENTINEL } from "@/shared/agent-notification";
import { chatOnlyBlocks, hasNoReplyText } from "@/shared/chat-only-context";
import { normalizeMessage } from "./pi-state";
import { decodeRuntimeNotice } from "./runtime-notices";
import type { MessagePresentation } from "./message-presentation";
import type { Runtime } from "./runtime";

function hasAttachments(presentation: MessagePresentation | undefined) {
  return Boolean(
    presentation?.sentFiles?.length ||
    presentation?.sites?.length ||
    presentation?.fileChanges?.length,
  );
}

function hasOutput(text: string | undefined, presentation: MessagePresentation | undefined) {
  const body = text?.trim();
  return body !== NO_REPLY_SENTINEL && (Boolean(body) || hasAttachments(presentation));
}

function visibleActivity(entry: EntryRecord): boolean {
  // Owner sends have one admission receipt even when the prompt is queued, then placed later.
  if (entry.kind === "batty.input-admitted") return true;
  if (entry.kind === "batty.rewound-delivery") {
    const { text, presentation } = entry.data as unknown as {
      text: string;
      presentation?: MessagePresentation;
    };
    const [, body] = /^\*\*Subagent [^\n]+ (?:report|result)\*\*\n\n([\s\S]*)$/.exec(text) ?? [];
    return body !== undefined && hasOutput(body, presentation);
  }

  const original = entry.model?.[0];
  if (entry.kind === "pi.assistant" && original?.role === "assistant") {
    if (!["stop", "length", "toolUse"].includes(original.stopReason)) return false;
    const message = normalizeMessage(original, 0);
    return (
      message?.role === "assistant" &&
      !hasNoReplyText(message.blocks) &&
      (Boolean(chatOnlyBlocks("assistant", message.blocks)) || hasAttachments(message))
    );
  }

  if (original?.role !== "user") return false;
  const notice = decodeRuntimeNotice(original.content);
  const presentation = notice?.data?.runtimePresentation as MessagePresentation | undefined;
  if (entry.kind === "batty.cron-result" && notice?.kind === "cron") {
    const cron = notice.data?.cron as { deliveredToUser?: boolean } | undefined;
    const direct = notice.data?.directDelivery as { text: string } | undefined;
    return cron?.deliveredToUser === true && hasOutput(direct?.text, presentation);
  }
  if (entry.kind === "pi.user" && notice?.kind === "subagent") {
    const report = notice.data?.subagent as { sessionId: string } | undefined;
    const heading = `[subagent ${report?.sessionId} report]\n`;
    if (!report || !notice.text.startsWith(heading)) return false;
    const formatted = notice.data?.runtimeNotice as { markdown: string } | undefined;
    return hasOutput(formatted?.markdown ?? notice.text.slice(heading.length), presentation);
  }
  return false;
}

export function observeBreakActivity(
  runtime: Runtime,
  onMessage: (at: number) => void,
): () => void {
  let last = 0;
  return runtime.harness.observeCommits({
    advance({ changes }) {
      // The provider timestamp is generation start; only publication means the reply was stored.
      const at = Math.max(last, Date.now());
      for (const change of changes) {
        if (change.type !== "entry" || change.value.conversationId !== runtime.main.id) continue;
        if (!visibleActivity(change.value)) continue;
        last = at;
        onMessage(at);
      }
    },
    end() {},
  }).detach;
}
