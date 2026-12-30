import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Context, Message } from "@earendil-works/pi-ai";
import type { ContextView } from "@earendil-works/pi-durable";
import { readAttachmentText } from "@/shared/message-attachments";
import {
  attachmentDelivery,
  deliveredSelectionText,
  describePresentation,
  formatAttachmentDelivery,
  type PresentedAssistant,
  type PresentedUserText,
} from "./message-presentation";

export const MODEL_FAILURE_NOTICE =
  "[Batty: the preceding model request failed. Any draft is incomplete. Do not retry automatically. Respect provider refusals.]";
export const BATTY_RUNTIME_NOTICE_CUSTOM_TYPE = "batty-runtime-notice";
export const STEERING_NOTICE_PREFIX = "Steering message from the calling agent:\n\n";
export const ASSIGNMENT_NOTICE_PREFIX = [
  "You are a subagent carrying out an assigned task, not the main assistant. Work only on this task in this execution scope.",
  "Make your final response self-contained.",
  "Assigned task:",
  "",
].join("\n\n");
export const STEERING_REQUEST_PREFIX = "batty-steer:";
const NOTICE_OPEN = "<batty-runtime-notice>";
const NOTICE_CLOSE = "</batty-runtime-notice>";
export type RuntimeNoticeKind = "cron" | "subagent" | "system";
export interface RuntimeNotice {
  kind: RuntimeNoticeKind;
  text: string;
  data?: Record<string, unknown>;
}

// Durable inputs use provider-compatible user messages. The envelope preserves
// their application type and full attachment metadata through admission and storage.
// Project it to notice.text only at the model boundary, including native summaries.
export function encodeRuntimeNotice(notice: RuntimeNotice): string {
  return `${NOTICE_OPEN}${JSON.stringify(notice)}${NOTICE_CLOSE}`;
}
export function decodeRuntimeNotice(content: unknown): RuntimeNotice | undefined {
  if (Array.isArray(content)) {
    if (content[0]?.type !== "text" || content.slice(1).some((block) => block?.type !== "image"))
      return undefined;
    content = content[0].text;
  }
  if (typeof content !== "string" || !content.startsWith(NOTICE_OPEN)) return undefined;
  if (!content.endsWith(NOTICE_CLOSE)) return undefined;
  try {
    const notice = JSON.parse(content.slice(NOTICE_OPEN.length, -NOTICE_CLOSE.length));
    if (
      !notice ||
      !["cron", "subagent", "system"].includes(notice.kind) ||
      typeof notice.text !== "string"
    )
      return undefined;
    return notice;
  } catch {
    return undefined;
  }
}

/** Project persisted envelopes, including those embedded in native compaction transcripts.
 * Attachment bodies remain in Durable history for UI display and explicit forwarding.
 */
function modelNoticeText(text: string): string {
  let result = "";
  let offset = 0;
  let start = text.indexOf(NOTICE_OPEN);
  while (start !== -1) {
    let end = text.indexOf(NOTICE_CLOSE, start + NOTICE_OPEN.length);
    let notice: RuntimeNotice | undefined;
    // A report or diff may itself contain the closing marker inside its JSON string.
    while (end !== -1) {
      notice = decodeRuntimeNotice(text.slice(start, end + NOTICE_CLOSE.length));
      if (notice) break;
      end = text.indexOf(NOTICE_CLOSE, end + NOTICE_CLOSE.length);
    }
    if (!notice) {
      start = text.indexOf(NOTICE_OPEN, start + NOTICE_OPEN.length);
      continue;
    }
    result += text.slice(offset, start) + notice.text;
    offset = end + NOTICE_CLOSE.length;
    start = text.indexOf(NOTICE_OPEN, offset);
  }
  return result + text.slice(offset);
}

export function unwrapRuntimeNoticeMessages(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    const notice = message.role === "user" && decodeRuntimeNotice(message.content);
    return notice && message.role === "user"
      ? {
          ...message,
          content: Array.isArray(message.content)
            ? [{ type: "text" as const, text: notice.text }, ...message.content.slice(1)]
            : notice.text,
        }
      : message;
  });
}

export function projectRuntimeNoticeMessage(message: Message): Message {
  if (message.role === "assistant") {
    const { battyPresentation: _presentation, ...modelMessage } = message as PresentedAssistant;
    const content = modelMessage.content
      .map((part) =>
        part.type === "text" ? { ...part, text: readAttachmentText(part.text).text } : part,
      )
      .filter((part) => part.type !== "text" || part.text);
    return { ...modelMessage, content };
  }
  if (message.role !== "user") return message;
  return {
    ...message,
    content:
      typeof message.content === "string"
        ? modelNoticeText(message.content)
        : message.content.map((block) => {
            if (block.type !== "text") return block;
            const { battyPresentation, ...text } = block as PresentedUserText;
            return {
              ...text,
              text: battyPresentation
                ? describePresentation(
                    text.text ||
                      (battyPresentation.sites?.some((site) => site.kind === "browser")
                        ? "A live browser is attached."
                        : ""),
                    battyPresentation,
                  )
                : modelNoticeText(text.text),
            };
          }),
  };
}

function projectModelHistoryMessage(original: Message): Message {
  const message = projectRuntimeNoticeMessage(original);
  if (message.role !== "assistant") return message;
  const selection = deliveredSelectionText((original as PresentedAssistant).battyPresentation);
  if (!selection) return message;
  const content = [...message.content];
  const firstVisible = content.findIndex((part) => part.type !== "thinking");
  content.splice(firstVisible === -1 ? content.length : firstVisible, 0, {
    type: "text",
    text: selection,
  });
  return { ...message, content };
}

function deliveryFrame(message: Message): Message | undefined {
  if (message.role !== "assistant") return undefined;
  const delivery = attachmentDelivery(message as PresentedAssistant);
  if (delivery)
    return {
      role: "user",
      content: formatAttachmentDelivery(delivery),
      timestamp: message.timestamp,
    };
}

function modelHistory(
  messages: readonly Message[],
  project = projectModelHistoryMessage,
  estimate = false,
): Message[] {
  const history: Message[] = [];
  let pending: Message | undefined;
  for (const original of messages) {
    if (pending && original.role !== "toolResult" && original.role !== "system") {
      history.push(pending);
      pending = undefined;
    }
    const message = project(original);
    const delivery = deliveryFrame(original);
    if (message.role === "assistant" && delivery && !estimate) {
      const last = message.content.findLastIndex((part) => part.type !== "thinking");
      if (last !== -1) history.push({ ...message, content: message.content.slice(0, last + 1) });
    } else {
      history.push(message);
    }
    if (delivery) pending = delivery;
  }
  if (
    pending &&
    (!estimate || messages.findLast((message) => message.role !== "system")?.role !== "assistant")
  )
    history.push(pending);
  return history;
}

export function projectRuntimeNoticeRequest(request: Context): Context {
  return { ...request, messages: modelHistory(request.messages) };
}

export function projectRuntimeNoticeContext(view: ContextView): ContextView {
  const projected = new Map<Message, Message>();
  const project = (message: Message) => {
    let result = projected.get(message);
    if (!result) {
      result = projectModelHistoryMessage(message);
      projected.set(message, result);
    }
    return result;
  };
  return {
    ...view,
    messages: modelHistory(view.messages, project, true),
    contributions: view.contributions.map((messages) =>
      messages.flatMap((original) => {
        const delivery = deliveryFrame(original);
        return delivery ? [project(original), delivery] : [project(original)];
      }),
    ),
  };
}

export function buildSubagentRuntimeNotice(_depth: number, prompt: string): RuntimeNotice {
  return {
    kind: "subagent",
    text: ASSIGNMENT_NOTICE_PREFIX + prompt.trim(),
  };
}

export function buildSubagentSteeringRuntimeNotice(prompt: string): RuntimeNotice {
  return { kind: "subagent", text: STEERING_NOTICE_PREFIX + prompt.trim() };
}

export function buildCronRuntimeNotice({
  scheduleLabel,
  prompt,
  phase = "run",
  now = new Date(),
}: {
  scheduleLabel: string;
  prompt: string;
  phase?: "run" | "delivery" | "skipped";
  now?: Date;
}): RuntimeNotice {
  return {
    kind: "cron",
    text: [
      `Cron ${phase === "run" ? "run triggered" : phase === "delivery" ? "result delivered" : "run skipped"}. Current time: ${now.toISOString()}. Schedule: ${scheduleLabel}.`,
      ...(phase === "run"
        ? [
            "You run in a separate execution scope, not the main assistant. Execute the scheduled task and make your final response self-contained.",
          ]
        : ["This is a runtime report, not a user request."]),
      `${phase === "run" ? "Assigned scheduled task" : "Scheduled prompt (for reference)"}:\n${prompt.trim()}`,
    ].join("\n\n"),
  };
}

export function buildRuntimeNoticeMessage(notice: RuntimeNotice, timestamp: number): AgentMessage {
  return {
    role: "custom",
    customType: `${BATTY_RUNTIME_NOTICE_CUSTOM_TYPE}:${notice.kind}`,
    content: notice.text,
    details: notice.data,
    timestamp,
  } as AgentMessage;
}
