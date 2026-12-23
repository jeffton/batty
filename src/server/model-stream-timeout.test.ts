import { afterEach, expect, test, vi } from "vite-plus/test";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { withModelStreamTimeout } from "./model-stream-timeout";
import { recoverNetwork } from "./network-recovery";
import { fixture } from "./orchestration-test-fixture";

const models = createModels();
models.setProvider(fauxProvider({ models: [{ id: "timeout-test" }] }).provider);
const model = models.getModel("faux", "timeout-test")!;

afterEach(() => vi.useRealTimers());

function pending(options: SimpleStreamOptions = {}) {
  const source = new AssistantMessageEventStream();
  let providerOptions: SimpleStreamOptions;
  const start = vi.fn((_model, _context, received) => {
    providerOptions = received;
    return source;
  });
  const output = withModelStreamTimeout(start)(model, { messages: [] }, options);
  return { source, output, start, options: () => providerOptions! };
}

test("silent provider is canceled and partial text survives without executing its unfinished tool call", async () => {
  vi.useFakeTimers();
  const state = pending({ timeoutMs: 1000 });
  const partial = fauxAssistantMessage([fauxText("Already streamed")]);
  state.source.push({ type: "text_delta", contentIndex: 0, delta: "Already streamed", partial });
  await vi.advanceTimersByTimeAsync(1000);
  const result = await state.output.result();
  expect(result).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("no provider progress"),
  });
  expect(result.content).toEqual(partial.content);
  expect(state.options().signal!.aborted).toBe(true);
  expect(state.start).toHaveBeenCalledTimes(1);
  // A late provider completion cannot overwrite the timeout.
  state.source.push({
    type: "done",
    reason: "stop",
    message: fauxAssistantMessage([fauxText("late")]),
  });
  expect(await state.output.result()).toBe(result);
});

test("reasoning and raw provider progress extend the idle deadline beyond total request duration", async () => {
  vi.useFakeTimers();
  const callback = vi.fn();
  const state = pending({ timeoutMs: 1000, onProviderStreamEvent: callback });
  let finished = false;
  void state.output.result().then(() => {
    finished = true;
  });
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(750);
    if (i % 2)
      await state.options().onProviderStreamEvent!(
        { type: "response.reasoning_text.delta", sequence_number: i, delta: "a" },
        model,
      );
    else
      state.source.push({
        type: "thinking_delta",
        contentIndex: 0,
        delta: "thinking",
        partial: fauxAssistantMessage([fauxThinking("thinking".repeat(i + 1))]),
      });
  }
  await vi.advanceTimersByTimeAsync(750);
  expect(finished).toBe(false);
  expect(callback).toHaveBeenCalledTimes(2);
  state.source.push({
    type: "done",
    reason: "stop",
    message: fauxAssistantMessage([fauxText("done")]),
  });
  expect((await state.output.result()).stopReason).toBe("stop");
  await vi.advanceTimersByTimeAsync(2000);
  expect(state.options().signal!.aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test("tool arguments reset the default 60-second idle deadline but transport pings do not", async () => {
  vi.useFakeTimers();
  const state = pending();
  const progress = state.options().onProviderStreamEvent!;
  await vi.advanceTimersByTimeAsync(59_000);
  await progress({ type: "response.function_call_arguments.delta", delta: "part" }, model);
  await vi.advanceTimersByTimeAsync(59_000);
  await progress({ type: "ping" }, model);
  await vi.advanceTimersByTimeAsync(999);
  expect(state.options().signal!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.options().signal!.aborted).toBe(true);
  expect(await state.output.result()).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("no provider progress for 60000 ms"),
  });
  expect(vi.getTimerCount()).toBe(0);
});

test("status events, duplicate deltas and unchanged tool arguments cannot extend a partial call", async () => {
  vi.useFakeTimers();
  const state = pending();
  const raw = state.options().onProviderStreamEvent!;
  const call = fauxToolCall("subagent", { action: "resume", sessionId: "42", prompt: "a" });
  const partial = fauxAssistantMessage([call]);
  state.source.push({ type: "toolcall_start", contentIndex: 0, partial });
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(59_000);
    call.arguments.prompt += "a";
    state.source.push({ type: "toolcall_delta", contentIndex: 0, partial, delta: "a" });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.options().signal!.aborted).toBe(false);
  }
  for (const type of [
    "ping",
    "heartbeat",
    "response.in_progress",
    "codex.rate_limits",
    "response.function_call_arguments.delta",
  ]) {
    await vi.advanceTimersByTimeAsync(11_999);
    await raw({ type, delta: "a", sequence_number: 12 }, model);
    state.source.push({ type: "toolcall_delta", contentIndex: 0, partial, delta: "a" });
  }
  await vi.advanceTimersByTimeAsync(5);
  expect(await state.output.result()).toMatchObject({
    stopReason: "error",
    rawStopReason: "model_stream_stalled",
    content: [],
  });
});

test.each(["done", "end"])(
  "the provider cannot strand result() after %s or dispatch late tools",
  async (end) => {
    vi.useFakeTimers();
    const state = pending();
    const completed = fauxAssistantMessage(
      [fauxToolCall("subagent", { action: "run", prompt: "should never run" })],
      { stopReason: "toolUse" },
    );
    const late = Promise.withResolvers<typeof completed>();
    vi.spyOn(state.source, "result").mockReturnValue(late.promise);
    if (end === "done") state.source.push({ type: "done", message: completed, reason: "toolUse" });
    else state.source.end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await state.output.result()).toMatchObject({
      stopReason: "error",
      rawStopReason: "model_stream_stalled",
      content: [],
    });
    late.resolve(completed);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.options().signal!.aborted).toBe(true);
    expect((await state.output.result()).stopReason).toBe("error");
  },
);

test.each([false, true])(
  "user cancellation is aborted, including cancellation before dispatch (%s)",
  async (alreadyAborted) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    if (alreadyAborted) controller.abort(new Error("User stopped"));
    const state = pending({ signal: controller.signal });
    if (!alreadyAborted) controller.abort(new Error("User stopped"));
    expect(await state.output.result()).toMatchObject({
      stopReason: "aborted",
      errorMessage: "User stopped",
    });
    expect(state.start).toHaveBeenCalledTimes(alreadyAborted ? 0 : 1);
    if (!alreadyAborted) expect(state.options().signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each(["abort", "timeout"])(
  "%s during image preparation prevents late provider dispatch",
  async (action) => {
    vi.useFakeTimers();
    let finish!: (request: { messages: [] }) => void;
    const preparing = new Promise<{ messages: [] }>((resolve) => {
      finish = resolve;
    });
    const provider = vi.fn();
    const controller = new AbortController();
    const stream = withModelStreamTimeout(provider, async () => preparing)(
      model,
      { messages: [] },
      { timeoutMs: 1000, signal: controller.signal },
    );
    if (action === "abort") controller.abort(new Error("User stopped"));
    else await vi.advanceTimersByTimeAsync(1000);
    expect((await stream.result()).stopReason).toBe(action === "abort" ? "aborted" : "error");
    finish({ messages: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each([
  { choices: [{ finish_reason: "content_filter" }] },
  { candidates: [{ finishReason: "SAFETY" }] },
  { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } },
])(
  "does not mark an explicit provider refusal as retryable when the stream stalls: %j",
  async (event) => {
    vi.useFakeTimers();
    const state = pending();
    await state.options().onProviderStreamEvent!(event, model);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await state.output.result()).toMatchObject({
      stopReason: "error",
      rawStopReason: "refusal",
    });
  },
);

test("raw provider refusal notifies onProviderRefusal once without injecting a synthetic start event", async () => {
  const onProviderRefusal = vi.fn();
  const source = new AssistantMessageEventStream();
  let capturedOptions: Parameters<ReturnType<typeof withModelStreamTimeout>>[2];
  const output = withModelStreamTimeout((_m, _c, options) => {
    capturedOptions = options;
    return source;
  })(model, { messages: [] }, {
    onProviderRefusal,
  } as Parameters<ReturnType<typeof withModelStreamTimeout>>[2]);
  const reply = fauxAssistantMessage([fauxText("I cannot assist with that.")]);
  const observed: string[] = [];
  const consumer = (async () => {
    for await (const event of output) observed.push(event.type);
  })();
  source.push({ type: "start", partial: { ...reply, content: [] } });
  await Promise.resolve();
  await capturedOptions!.onProviderStreamEvent!(
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "refusal", refusal: "" },
    },
    model,
  );
  await capturedOptions!.onProviderStreamEvent!(
    {
      type: "response.refusal.delta",
      output_index: 0,
      content_index: 0,
      delta: "I cannot assist with that.",
    },
    model,
  );
  source.push({ type: "done", reason: "stop", message: reply });
  source.end(reply);
  await consumer;
  expect(onProviderRefusal).toHaveBeenCalledTimes(1);
  expect(observed).toEqual(["start", "done"]);
});

test("upstream errors remain errors and release the idle timer", async () => {
  vi.useFakeTimers();
  const state = pending();
  const error = fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" });
  state.source.push({ type: "error", reason: "error", error });
  expect(await state.output.result()).toBe(error);
  expect(vi.getTimerCount()).toBe(0);
});

test("a known Codex HTTP failure is not retryable when its response body stalls", async () => {
  vi.useFakeTimers();
  const received = Promise.withResolvers<void>();
  const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
  const stream = withModelStreamTimeout((_model, request, options) =>
    codexStream(
      { ...model, api: "openai-codex-responses", provider: "openai-codex" },
      normalizeContext(request),
      {
        ...options,
        apiKey,
        transport: "sse",
        fetch: async () => new Response(new ReadableStream(), { status: 401 }),
      },
    ),
  )(model, { messages: [] }, { onResponse: () => received.resolve() });
  await received.promise;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await stream.result()).toMatchObject({
    stopReason: "error",
    rawStopReason: "model_stream_provider_error",
    errorMessage: "Provider returned HTTP 401 before the stream stalled",
  });
});

test("Codex cancels a silent SSE response body at the default 60-second idle deadline", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"type":"response.created","response":{"id":"test-response"}}\n\n',
        ),
      );
    },
    cancel,
  });
  const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
  const fetch = vi.fn(async () => new Response(body));
  const output = withModelStreamTimeout((_model, request, options) =>
    codexStream(
      { ...model, api: "openai-codex-responses", provider: "openai-codex" },
      normalizeContext(request),
      { ...options, apiKey, transport: "sse", fetch },
    ),
  )(model, { messages: [] });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(cancel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await output.result()).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("no provider progress for 60000 ms"),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

test.each(["websocket", "sse"] as const)(
  "Codex %s credits sequenced argument bytes but rejects replay and keepalives",
  async (transport) => {
    const events = [
      { type: "response.created", response: { id: "fixture" } },
      {
        type: "response.output_item.added",
        sequence_number: 1,
        output_index: 0,
        item: { type: "function_call", id: "a", call_id: "b", name: "subagent", arguments: "" },
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: '{"action":"resume","sessionId":"42","prompt":"still generating',
      },
    ];
    const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(ws, "listening");
    const address = ws.address() as { port: number };
    const started = Promise.withResolvers<void>();
    let received = Promise.withResolvers<void>();
    let send: (event: object) => void;
    ws.on("connection", (peer) => {
      peer.once("message", () => {
        send = (event) => peer.send(JSON.stringify(event));
        events.forEach(send);
      });
    });
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              send = (event) =>
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
              events.forEach(send);
            },
          }),
        ),
    );
    const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
    try {
      vi.useFakeTimers();
      const output = withModelStreamTimeout((_model, request, options) =>
        codexStream(
          {
            ...model,
            api: "openai-codex-responses",
            provider: "openai-codex",
            baseUrl: `http://127.0.0.1:${address.port}`,
          },
          normalizeContext(request),
          { ...options, transport, apiKey, fetch },
        ),
      )(model, { messages: [] }, { onProviderStreamEvent: () => received.resolve() });
      const deltas: string[] = [];
      let starts = 0;
      const read = (async () => {
        for await (const event of output) {
          if (event.type === "toolcall_start") starts++;
          if (event.type === "toolcall_delta") {
            deltas.push(event.delta);
            started.resolve();
          }
        }
      })();
      await started.promise;
      await vi.advanceTimersByTimeAsync(0);
      async function packet(event: object) {
        received = Promise.withResolvers<void>();
        send(event);
        await received.promise;
        await vi.advanceTimersByTimeAsync(0);
      }
      const argument = (sequence_number: number, delta: string) => ({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        sequence_number,
        delta,
      });
      const chunks = ["\\u", "0", "0", "4", "1", "x"];
      for (const [seq, chunk] of chunks.entries()) {
        await vi.advanceTimersByTimeAsync(59_000);
        await packet(argument(seq + 3, chunk));
      }
      for (const type of ["heartbeat", "ping", "response.in_progress"]) {
        await vi.advanceTimersByTimeAsync(19_000);
        send!(argument(8, "x"));
        send!(events[1]!);
        await packet({ type });
      }
      expect(starts).toBe(1);
      expect(deltas.slice(1)).toEqual(chunks);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await output.result()).toMatchObject({
        stopReason: "error",
        rawStopReason: "model_stream_stalled",
        content: [],
      });
      await read;
      expect(fetch).toHaveBeenCalledTimes(transport === "sse" ? 1 : 0);
    } finally {
      vi.useRealTimers();
      for (const peer of ws.clients) peer.terminate();
      await new Promise<void>((resolve) => ws.close(() => resolve()));
    }
  },
);

test("durable run exposes a timeout and does not execute a completed tool call from an incomplete response", async () => {
  const state = await fixture();
  const tool = vi.fn(async () => ({ output: [{ type: "text" as const, text: "executed" }] }));
  state.registry.install({
    name: "timeout-test",
    tools: [
      {
        name: "should_not_run",
        description: "test",
        parameters: { type: "object", properties: {} },
        execute: tool,
      },
    ],
  });
  state.models.streamSimple = recoverNetwork(
    withModelStreamTimeout((_model, _request, options) => {
      const source = new AssistantMessageEventStream();
      const partial = fauxAssistantMessage([
        { type: "toolCall", id: "not-completed", name: "should_not_run", arguments: {} },
      ]);
      source.push({
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: partial.content[0] as never,
        partial,
      });
      options?.signal?.addEventListener("abort", () => source.end(partial), { once: true });
      return source;
    }),
  );
  const stream = state.models.streamSimple.bind(state.models);
  state.models.streamSimple = (model, request, options) =>
    stream(model, request, { ...options, timeoutMs: 30 });
  const { harness, main } = await state.open();
  await (await main.submit({ type: "input", content: "test silence" }, context)).wait(context);
  const live = await harness.snapshot(LiveDoc, main.id, context);
  expect(live?.run).toBeUndefined();
  expect(live?.runFailure).toMatchObject({
    reason: "model_error",
    detail: expect.stringContaining("stalled"),
  });
  expect(tool).not.toHaveBeenCalled();
});

test("a tool can run longer than the model idle timeout without being canceled", async () => {
  const state = await fixture();
  const tool = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
    return { output: [{ type: "text" as const, text: "tool finished" }] };
  });
  state.registry.install({
    name: "slow-tool-test",
    tools: [
      {
        name: "slow_tool",
        description: "test",
        parameters: { type: "object", properties: {} },
        execute: tool,
      },
    ],
  });
  const stream = withModelStreamTimeout(state.models.streamSimple.bind(state.models));
  state.models.streamSimple = (model, request, options) =>
    stream(model, request, { ...options, timeoutMs: 40 });
  state.faux.setResponses([
    fauxAssistantMessage(
      [{ type: "toolCall", id: "slow-call", name: "slow_tool", arguments: {} }],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxText("Finished after the tool")]),
  ]);
  const { harness, main } = await state.open();
  await (await main.submit({ type: "input", content: "run the slow tool" }, context)).wait(context);
  expect(tool).toHaveBeenCalledTimes(1);
  expect((await harness.snapshot(LiveDoc, main.id, context))?.runFailure).toBeUndefined();
  expect(JSON.stringify((await main.context(context)).entries)).toContain(
    "Finished after the tool",
  );
});
