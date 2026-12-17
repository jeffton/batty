import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

type ProviderEvent = {
  type?: string;
  delta?: string;
  sequence_number?: number;
};

// The provider mutates the argument object in place. Measure growth without
// serializing the accumulated prompt or file contents again for every token.
function argumentSize(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (!value || typeof value !== "object") return String(value).length;
  let size = 0;
  for (const [key, field] of Object.entries(value)) size += 1 + key.length + argumentSize(field);
  return size;
}

export function modelStreamProgress() {
  const milestones = new Set<string>();
  const sizes = new Map<number, number>();
  let lastSequence = -1;
  let lastRawDelta: string | undefined;
  const once = (key: string) => {
    if (milestones.has(key)) return false;
    milestones.add(key);
    return true;
  };

  function provider(event: unknown) {
    if (!event || typeof event !== "object") return false;
    const { type, sequence_number: sequence, delta } = event as ProviderEvent;
    if (sequence !== undefined) {
      if (sequence <= lastSequence) return false;
      lastSequence = sequence;
    }
    if (type === "response.created" || type === "response.completed") return once(type);
    if (typeof delta !== "string" || !delta.trim()) return false;
    switch (type) {
      case "response.reasoning.delta":
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_encrypted_content.delta":
        break;
      case "response.function_call_arguments.delta":
      case "response.custom_tool_call_input.delta":
        // Once Pi has opened the tool, require its parsed input to advance.
        if (milestones.has("tool")) return false;
        break;
      default:
        return false;
    }
    if (sequence === undefined && lastRawDelta === delta) return false;
    lastRawDelta = delta;
    return true;
  }

  function normalized(event: Exclude<AssistantMessageEvent, { type: "done" | "error" }>) {
    if (event.type === "start") return once("start");
    const { type, contentIndex, partial } = event;
    const block = partial.content[contentIndex];
    if (type.endsWith("_end")) return once(`${contentIndex}:${type}`);
    if (type === "toolcall_start") milestones.add("tool");
    const size =
      block?.type === "toolCall"
        ? argumentSize(block.arguments)
        : block?.type === "thinking"
          ? block.thinking.length
          : block?.type === "text"
            ? block.text.length
            : 0;
    const previous = sizes.get(contentIndex);
    if (previous !== undefined && size <= previous) return false;
    sizes.set(contentIndex, size);
    return size > 0 || type.endsWith("_start");
  }
  return { provider, normalized };
}
