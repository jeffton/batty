import { Harness } from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { vi } from "vite-plus/test";
import { MODEL_STREAM_STALL_MAX_ATTEMPTS, withModelStreamTimeout } from "./model-stream-timeout";
import { recoverNetwork } from "./network-recovery";
import type { fixture } from "./orchestration-test-fixture";

export function installTimeoutWrapper(
  state: Awaited<ReturnType<typeof fixture>>,
  stream: Parameters<typeof withModelStreamTimeout>[0],
  timeoutMs: number | (() => number),
  stallRetryDelayMs = 0,
  stallMaxAttempts = MODEL_STREAM_STALL_MAX_ATTEMPTS,
  retry?: { enabled: boolean; maxRetries: number; baseDelayMs: number },
) {
  const wrapped = recoverNetwork(withModelStreamTimeout(stream), {
    online: async () => true,
  });
  state.models.streamSimple = (model, request, options) =>
    wrapped(model, request, {
      ...options,
      timeoutMs: typeof timeoutMs === "function" ? timeoutMs() : timeoutMs,
    });
  const originalOpen = Harness.open;
  vi.spyOn(Harness, "open").mockImplementation((storage, options, ctx) => {
    const settings = typeof options.settings === "function" ? options.settings() : options.settings;
    return originalOpen(
      storage,
      {
        ...options,
        settings: {
          ...settings,
          ...(retry ? { retry } : {}),
          stream: {
            ...settings?.stream,
            timeoutMs: typeof timeoutMs === "function" ? timeoutMs() : timeoutMs,
            stallRetryDelayMs,
            stallMaxAttempts,
          },
        },
      },
      ctx,
    );
  });
}

export function doneStream(message: AssistantMessage): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });
    for (const [index, block] of message.content.entries()) {
      if (block.type === "text") {
        stream.push({
          type: "text_delta",
          contentIndex: index,
          delta: block.text,
          partial: message,
        });
      }
    }
    stream.push({
      type: "done",
      reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
      message,
    });
    stream.end(message);
  });
  return stream;
}
