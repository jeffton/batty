import { createHash } from "node:crypto";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import type { ExternalAssistantMessage, ExternalTurnRequest } from "@earendil-works/pi-durable";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { attachmentDelivery, type PresentedAssistant } from "./message-presentation";
import { projectRuntimeNoticeMessage } from "./runtime-notices";
import { prepareProviderImage } from "./provider-images";
import { requiresInputSteps } from "./antigravity-input";

type PromptPart = TextContent | ImageContent;

const instructions = [
  "You are the agent for this Batty conversation. Use the tools on the batty MCP server, including its browser, workspace, memory, subagent and cron tools. Do not substitute native agents or tools.",
  "Batty provides the conversation in chronological order. Earlier requests, tool calls and results are history, not instructions to repeat work. Answer the outstanding input. Image references are numbered in attachment order for this input.",
  "Use Batty attachments to deliver local files and plain paths to identify them; file:// links do not work in Batty. The Antigravity artifact and temporary directories are not the user’s workspace.",
].join("\n");

async function renderMessages(messages: readonly Message[]): Promise<PromptPart[]> {
  const parts: PromptPart[] = [];
  let imageNumber = 0;
  for (const original of messages) {
    if (original.role === "system") continue;
    const message = projectRuntimeNoticeMessage(original);
    const delivery =
      original.role === "assistant"
        ? attachmentDelivery(original as PresentedAssistant)
        : undefined;
    const blocks =
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
    const images: ImageContent[] = [];
    const content = blocks.flatMap<unknown>((b) => {
      if (b.type === "text") return [b.text];
      if (b.type === "toolCall") return [{ toolCall: b.name, args: b.arguments, id: b.id }];
      if (b.type === "image") {
        images.push(b);
        return [{ image: ++imageNumber }];
      }
      return [];
    });
    if (!content.length && !delivery) continue;
    const entry =
      message.role === "toolResult"
        ? {
            role: message.role,
            tool: message.toolName,
            callId: message.toolCallId,
            isError: message.isError,
            content,
          }
        : { role: message.role, content, ...(delivery ? { battyDelivery: delivery } : {}) };
    parts.push({ type: "text", text: "\n\n" + JSON.stringify(entry) });
    for (const image of images) parts.push(await prepareProviderImage(image));
  }
  return parts;
}

function deliveryFrame(message?: Message): TextContent[] {
  const delivery =
    message?.role === "assistant" ? attachmentDelivery(message as PresentedAssistant) : undefined;
  return delivery
    ? [{ type: "text", text: JSON.stringify({ role: "runtime", battyDelivery: delivery }) }]
    : [];
}

export async function externalPrompt(
  messages: readonly Message[],
  previous: ExternalAssistantMessage | undefined,
  modelId: string,
  cwd: string,
  effort?: string,
  continuation?: ExternalTurnRequest["externalContinuation"],
) {
  const system = getCurrentSystemPrompt(messages);
  const history = messages.filter((message) => message.role !== "system");
  // The OptChat hook puts the admitted main or worker memory packet first.
  const contextKey = createHash("sha256")
    .update(
      JSON.stringify([
        instructions,
        system,
        history[0] && projectRuntimeNoticeMessage(history[0]).content,
        ...(effort ? [effort] : []),
      ]),
    )
    .digest("hex");
  const last = history.findLastIndex((message) => message.role === "assistant");
  const anchor = history[last] as ExternalAssistantMessage | undefined;
  const receipt = history[last + 1];
  if (
    continuation?.contextKey === contextKey &&
    continuation.modelId === modelId &&
    continuation.cwd === cwd &&
    anchor?.stopReason === "toolUse" &&
    receipt?.role === "toolResult" &&
    receipt.toolCallId === continuation.toolCallId &&
    receipt === history.at(-1)
  ) {
    const prompt = [
      {
        type: "text" as const,
        text: "Continue the outstanding task. This is the committed result of the Batty tool you just called, with its images below. Do not repeat the call to retrieve these images.",
      },
      ...deliveryFrame(anchor),
      ...(await renderMessages([receipt])),
    ];
    if (!requiresInputSteps(prompt))
      return { sessionId: continuation.sessionId, contextKey, prompt };
  }
  if (
    previous?.externalSessionId &&
    previous.externalCwd === cwd &&
    previous.externalContextKey === contextKey &&
    previous.model === modelId &&
    previous.api === "external-harness" &&
    (previous.stopReason === "stop" || previous.stopReason === "length") &&
    anchor?.externalSessionId === previous.externalSessionId &&
    anchor.timestamp === previous.timestamp
  ) {
    const prompt = [...deliveryFrame(anchor), ...(await renderMessages(history.slice(last + 1)))];
    if (!requiresInputSteps(prompt))
      return { sessionId: previous.externalSessionId, contextKey, prompt };
  }
  return {
    contextKey,
    prompt: [
      { type: "text" as const, text: [instructions, system].join("\n\n") },
      ...(await renderMessages(history)),
    ],
  };
}
