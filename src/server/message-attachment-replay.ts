import type { EntryRecord } from "@earendil-works/pi-durable";
import {
  applyMessageAttachments,
  type PresentedAssistant,
  type SelectionResolver,
} from "./message-presentation";
type EntryMessage = NonNullable<EntryRecord["model"]>[number];

async function replayMessage(message: EntryMessage, resolve: SelectionResolver) {
  if (
    message.role === "assistant" &&
    message.content.some(
      (part) => part.type === "text" && part.text.includes("<batty-attachments>"),
    )
  ) {
    const assistant: PresentedAssistant = { ...message };
    await applyMessageAttachments(assistant, resolve);
    return assistant;
  }
  return message;
}

export async function replayEntryAttachments(
  entries: readonly EntryRecord[],
  resolve: SelectionResolver,
) {
  return Promise.all(
    entries.map(async (entry) =>
      entry.model
        ? {
            ...entry,
            model: await Promise.all(entry.model.map((message) => replayMessage(message, resolve))),
          }
        : entry,
    ),
  );
}
