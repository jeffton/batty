import type { Models } from "@earendil-works/pi-ai/models";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { modelStreamProgress } from "./model-stream-progress";

export const MODEL_STREAM_IDLE_TIMEOUT_MS = 60_000;
export const MODEL_STREAM_STALL_MAX_ATTEMPTS = 10;

function isProviderRefusalEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const record = event as {
    type?: unknown;
    part?: { type?: unknown };
    delta?: { stop_reason?: unknown };
    item?: { content?: Array<{ type?: unknown }> };
    choices?: Array<{ finish_reason?: unknown; delta?: { refusal?: unknown } }>;
    promptFeedback?: { blockReason?: string };
    candidates?: Array<{ finishReason?: unknown }>;
    response?: { incomplete_details?: { reason?: unknown } };
  };
  if (record.response?.incomplete_details?.reason === "content_filter") return true;
  if (
    record.choices?.some(
      (choice) =>
        choice.finish_reason === "content_filter" ||
        (typeof choice.delta?.refusal === "string" && choice.delta.refusal.length > 0),
    )
  )
    return true;
  if (
    record.promptFeedback?.blockReason &&
    record.promptFeedback.blockReason !== "BLOCK_REASON_UNSPECIFIED"
  )
    return true;
  if (
    record.candidates?.some(
      ({ finishReason }) =>
        typeof finishReason === "string" &&
        /^(SAFETY|IMAGE_SAFETY|PROHIBITED_CONTENT|IMAGE_PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_RECITATION)$/.test(
          finishReason,
        ),
    )
  )
    return true;
  if (record.type === "response.refusal.delta" || record.type === "response.refusal.done")
    return true;
  if (
    (record.type === "response.content_part.added" ||
      record.type === "response.content_part.done") &&
    record.part?.type === "refusal"
  )
    return true;
  if (
    record.type === "response.output_item.done" &&
    Array.isArray(record.item?.content) &&
    record.item.content.some((part) => part?.type === "refusal")
  )
    return true;
  if (
    record.type === "message_delta" &&
    (record.delta?.stop_reason === "refusal" || record.delta?.stop_reason === "sensitive")
  )
    return true;
  return false;
}

/** Provider timeouts may cover only response headers. Bound silence through completion,
 * not total reasoning time, tool execution, or durable/offline waits. */
export function withModelStreamTimeout(
  streamSimple: Models["streamSimple"],
  prepareRequest?: (request: Context) => Promise<Context>,
): Models["streamSimple"] {
  return (model, context, options) => {
    const timeoutMs = options?.timeoutMs ?? MODEL_STREAM_IDLE_TIMEOUT_MS;
    const controller = new AbortController();
    const output = new AssistantMessageEventStream();
    const advances = modelStreamProgress();
    let partial: AssistantMessage | undefined;
    let settled = false;
    let awaitingResult = false;
    let sawRefusal = false;
    let sourceStarted = false;
    let failedStatus: number | undefined;
    let sawProviderFailure = false;
    let terminalError: AssistantMessage | undefined;
    let timer: ReturnType<typeof setTimeout>;

    const cleanup = () => {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown, reason: "error" | "aborted" | "stalled" = "error") => {
      if (settled) return;
      settled = true;
      cleanup();
      // Copy before aborting: providers mutate their partial when cancellation arrives.
      const message: AssistantMessage = {
        ...(partial || terminalError
          ? structuredClone((terminalError ?? partial)!)
          : {
              role: "assistant" as const,
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              timestamp: Date.now(),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            }),
        stopReason: reason === "aborted" ? "aborted" : "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
      if (reason === "stalled") {
        if (sawRefusal) message.rawStopReason = "refusal";
        else if (terminalError)
          message.errorMessage = terminalError.errorMessage ?? message.errorMessage;
        else if (failedStatus !== undefined || sawProviderFailure) {
          message.rawStopReason = "model_stream_provider_error";
          const failure =
            failedStatus === undefined
              ? "Provider reported an error"
              : `Provider returned HTTP ${failedStatus}`;
          message.errorMessage = `${failure} before the stream stalled`;
        } else if (sourceStarted) message.rawStopReason = "model_stream_stalled";
        message.content = message.content.filter((block) => block.type !== "toolCall");
      }
      output.push({
        type: "error",
        reason: reason === "aborted" ? "aborted" : "error",
        error: message,
      });
      output.end();
      controller.abort(error);
    };
    const onAbort = () => fail(options!.signal!.reason, "aborted");
    const progress = () => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new Error(
          `Model stream stalled: no provider progress for ${timeoutMs} ms (${model.provider}/${model.id})`,
        );
        console.warn(error.message);
        fail(error, "stalled");
      }, timeoutMs);
      timer.unref();
    };

    if (options?.signal?.aborted) {
      onAbort();
      return output;
    }
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    progress();
    void (async () => {
      const prepared = prepareRequest ? await prepareRequest(context) : context;
      if (settled) return;
      // Keep the provider's own idle/header timer from racing this watchdog at the same deadline.
      const {
        timeoutMs: _timeoutMs,
        onProviderRefusal,
        ...upstreamOptions
      } = (options as (typeof options & { onProviderRefusal?: () => void }) | undefined) ?? {};
      sourceStarted = true;
      const source = streamSimple(model, prepared, {
        ...upstreamOptions,
        signal: controller.signal,
        onResponse: (response, eventModel) => {
          if (settled) return;
          failedStatus = response.status >= 400 ? response.status : undefined;
          return options?.onResponse?.(response, eventModel);
        },
        onProviderStreamEvent: (event, eventModel) => {
          if (settled) return;
          if (isProviderRefusalEvent(event) && !sawRefusal) {
            sawRefusal = true;
            onProviderRefusal?.();
          }
          if (
            event &&
            typeof event === "object" &&
            "type" in event &&
            (event.type === "error" || event.type === "response.failed")
          ) {
            sawProviderFailure = true;
          }
          if (!awaitingResult && advances.provider(event)) progress();
          return options?.onProviderStreamEvent?.(event, eventModel);
        },
      });
      for await (const event of source) {
        if (settled) return;
        if (event.type === "done" || event.type === "error") {
          awaitingResult = true;
          if (event.type === "error") terminalError = event.error;
          progress();
          await source.result();
          if (settled) return;
          settled = true;
          cleanup();
          output.push(
            event.type === "error" && sawRefusal
              ? { ...event, error: { ...event.error, rawStopReason: "refusal" } }
              : event,
          );
          output.end();
          return;
        }
        partial = event.partial;
        if (advances.normalized(event)) progress();
        output.push(event);
      }
      awaitingResult = true;
      const result = await source.result();
      if (settled) return;
      settled = true;
      cleanup();
      output.end(result);
    })().catch((error: unknown) => fail(error));
    return output;
  };
}
