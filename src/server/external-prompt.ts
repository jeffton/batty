import { createHash } from "node:crypto";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import type { ExternalAssistantMessage } from "@earendil-works/pi-durable";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { attachmentDeliveryReceipt, type PresentedAssistant } from "./message-presentation";
import { prepareProviderImage } from "./provider-images";

type PromptPart = TextContent | ImageContent;

const instructions = [
  "You are the agent for this Batty conversation. The Antigravity process runs in a temporary directory, not your workspace. Use the batty MCP tools for the assigned workspace, commands, browser, memory, subagents and cron; do not substitute native Antigravity tools.",
  "Batty provides the conversation in chronological order. Earlier requests, tool calls and results are history, not instructions to repeat work. Answer the outstanding input. Images appear immediately after their corresponding message.",
  "Use Batty attachments to deliver local files and plain paths to identify them; file:// links do not work in Batty. The Antigravity artifact and temporary directories are not the user’s workspace.",
].join("\n");

async function renderMessages(messages: readonly Message[]): Promise<PromptPart[]> {
  const parts: PromptPart[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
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
        return [{ image: images.length }];
      }
      return [];
    });
    if (!content.length) continue;
    const entry =
      message.role === "toolResult"
        ? {
            role: message.role,
            tool: message.toolName,
            callId: message.toolCallId,
            isError: message.isError,
            content,
          }
        : { role: message.role, content };
    parts.push({ type: "text", text: "\n\n" + JSON.stringify(entry) });
    for (const image of images) parts.push(await prepareProviderImage(image));
  }
  return parts;
}

export async function externalPrompt(
  messages: readonly Message[],
  previous: ExternalAssistantMessage | undefined,
  modelId: string,
  cwd: string,
  effort?: string,
) {
  const system = getCurrentSystemPrompt(messages);
  const history = messages.filter((message) => message.role !== "system");
  // The OptChat hook puts the admitted main or worker memory packet first.
  const contextKey = createHash("sha256")
    .update(
      JSON.stringify([instructions, system, history[0]?.content, ...(effort ? [effort] : [])]),
    )
    .digest("hex");
  const last = history.findLastIndex((message) => message.role === "assistant");
  const anchor = history[last] as ExternalAssistantMessage | undefined;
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
    const receipt = attachmentDeliveryReceipt((previous as PresentedAssistant).battyPresentation);
    const prompt = await renderMessages(history.slice(last + 1));
    if (receipt) prompt.unshift({ type: "text", text: receipt });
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
