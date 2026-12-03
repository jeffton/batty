import type { Message } from "@earendil-works/pi-ai";

export function isMainMemoryView(message: Message): boolean {
  if (message.role !== "user") return false;
  const content =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
  if (
    content.startsWith("<main-memory-background>\n") &&
    content.endsWith("\n</main-memory-background>")
  )
    return true;
  if (message.timestamp !== 0) return false;
  return /^<chat>\n(?:\d+\+\d+\|[^\n]*(?:\n\d+\+\d+\|[^\n]*)*)?\n<\/chat>(?:\n<!-- batty-optchat:[^\n]+ -->)?$/.test(
    content,
  );
}
