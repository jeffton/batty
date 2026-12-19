import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { GenerationTask, Harness, hook, LiveDoc } from "@earendil-works/pi-durable";
import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";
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
import { loadConfig } from "./config";
import {
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_STREAM_STALL_MAX_ATTEMPTS,
  withModelStreamTimeout,
} from "./model-stream-timeout";
import { recoverNetwork } from "./network-recovery";
import { writeStoredOptions } from "./options";
import { fixture, until } from "./orchestration-test-fixture";
import { Runtime } from "./runtime";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function installTimeoutWrapper(
  state: Awaited<ReturnType<typeof fixture>>,
  stream: Parameters<typeof withModelStreamTimeout>[0],
  timeoutMs: number,
  stallRetryDelayMs = 0,
  stallMaxAttempts?: number,
) {
  const wrapped = recoverNetwork(withModelStreamTimeout(stream), {
    online: async () => true,
  });
  state.models.streamSimple = (model, request, options) =>
    wrapped(model, request, { ...options, timeoutMs });
  const originalOpen = Harness.open;
  vi.spyOn(Harness, "open").mockImplementation((storage, options, ctx) => {
    const settings = typeof options.settings === "function" ? options.settings() : options.settings;
    return originalOpen(
      storage,
      {
        ...options,
        settings: {
          ...settings,
          stream: {
            ...settings?.stream,
            timeoutMs,
            stallRetryDelayMs,
            ...(stallMaxAttempts !== undefined ? { stallMaxAttempts } : {}),
          },
        },
      },
      ctx,
    );
  });
}

function doneStream(message: AssistantMessage): AssistantMessageEventStream {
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

test("fake timers: 30s stalls retry up to exactly 5 attempts and fail visibly after the 5th", async () => {
  vi.useFakeTimers();
  const state = await fixture();
  const calls: { startedAt: number; signal?: AbortSignal }[] = [];
  const started = Array.from({ length: MODEL_STREAM_STALL_MAX_ATTEMPTS }, () =>
    Promise.withResolvers<void>(),
  );
  installTimeoutWrapper(
    state,
    (_model, _request, options) => {
      const index = calls.length;
      calls.push({ startedAt: Date.now(), signal: options?.signal });
      started[index]?.resolve();
      return new AssistantMessageEventStream();
    },
    MODEL_STREAM_IDLE_TIMEOUT_MS,
    1_000,
  );
  const { harness, main } = await state.open();
  const submission = await main.submit({ type: "input", content: "stall five times" }, context);
  const settled = submission.wait(context);

  for (let attempt = 1; attempt <= MODEL_STREAM_STALL_MAX_ATTEMPTS; attempt++) {
    await started[attempt - 1]!.promise;
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS - 1);
    expect(calls[attempt - 1]!.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls[attempt - 1]!.signal?.aborted).toBe(true);
    if (attempt < MODEL_STREAM_STALL_MAX_ATTEMPTS) {
      // Let the immediate retry-state commit settle without advancing fake timers.
      for (let i = 0; i < 20; i++) {
        if ((await harness.snapshot(LiveDoc, main.id, context))?.generation?.stallRetry) break;
        await Promise.resolve();
      }
      expect((await harness.snapshot(LiveDoc, main.id, context))?.generation?.stallRetry).toEqual({
        attempt: attempt + 1,
        maxAttempts: MODEL_STREAM_STALL_MAX_ATTEMPTS,
      });
      await vi.advanceTimersByTimeAsync(1_000);
    }
  }

  expect(await settled).toMatchObject({
    status: "unanswered",
    reason: "model_error",
    detail: expect.stringContaining("(after 5 attempts)"),
  });
  expect(calls).toHaveLength(5);
  const entries = (await main.context(context)).entries;
  const assistantErrors = entries
    .flatMap((entry) => entry.model ?? [])
    .filter(
      (message): message is AssistantMessage =>
        message.role === "assistant" && message.stopReason === "error",
    );
  expect(assistantErrors).toHaveLength(1);
  expect(assistantErrors[0]!.errorMessage).toContain("Model stream stalled");
  expect(assistantErrors[0]!.errorMessage).toContain("(after 5 attempts)");
  const live = await harness.snapshot(LiveDoc, main.id, context);
  expect(live?.generation).toBeUndefined();
  expect(live?.run).toBeUndefined();
});

test("fake timers: 1st attempt success stops immediately and 3rd attempt success recovers cleanly", async () => {
  vi.useFakeTimers();
  const state = await fixture();
  let calls = 0;
  let mode: "first" | "third" = "first";
  installTimeoutWrapper(
    state,
    () => {
      calls++;
      if (mode === "first") return doneStream(fauxAssistantMessage([fauxText("Immediate reply")]));
      if (calls < 4) return new AssistantMessageEventStream();
      return doneStream(fauxAssistantMessage([fauxText("Recovered on attempt three")]));
    },
    MODEL_STREAM_IDLE_TIMEOUT_MS,
    500,
  );
  const { harness, main } = await state.open();

  const first = await main.submit({ type: "input", content: "works immediately" }, context);
  expect((await first.wait(context)).status).toBe("done");
  expect(calls).toBe(1);
  expect((await harness.snapshot(LiveDoc, main.id, context))?.runFailure).toBeUndefined();

  mode = "third";
  const second = await main.submit({ type: "input", content: "works on third" }, context);
  const secondWait = second.wait(context);
  await vi.waitFor(() => expect(calls).toBe(2));
  await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS + 500);
  await vi.waitFor(() => expect(calls).toBe(3));
  await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS + 500);
  await vi.waitFor(() => expect(calls).toBe(4));
  expect((await secondWait).status).toBe("done");
  expect(calls).toBe(4);
  const messages = (await main.context(context)).entries.flatMap((entry) => entry.model ?? []);
  const replies = messages.filter((message) => message.role === "assistant");
  expect(replies).toHaveLength(2);
  expect(replies[1]!.stopReason).toBe("stop");
  expect(JSON.stringify(replies[1]!.content)).toContain("Recovered on attempt three");
  expect(JSON.stringify(messages)).not.toContain("Model stream stalled");
});

test("abandoned partial text, thinking and tool call are cleared before retry with zero duplication or tool execution", async () => {
  const state = await fixture();
  const tool = vi.fn(async () => ({ output: [{ type: "text" as const, text: "MUST NOT RUN" }] }));
  state.registry.install({
    name: "retry-partial-test",
    tools: [
      {
        name: "dangerous_side_effect",
        description: "must never run from a stalled attempt",
        parameters: { type: "object", properties: {} },
        execute: tool,
      },
    ],
  });
  let attempt = 0;
  const attempt2Gate = Promise.withResolvers<void>();
  const attempt2Started = Promise.withResolvers<void>();
  installTimeoutWrapper(
    state,
    (_model, _request, options) => {
      attempt++;
      if (attempt === 1) {
        const source = new AssistantMessageEventStream();
        const call = fauxToolCall("dangerous_side_effect", {});
        const partial = fauxAssistantMessage([
          fauxThinking("Abandoned reasoning"),
          fauxText("Abandoned partial text"),
          call,
        ]);
        source.push({
          type: "thinking_delta",
          contentIndex: 0,
          delta: "Abandoned reasoning",
          partial,
        });
        source.push({
          type: "text_delta",
          contentIndex: 1,
          delta: "Abandoned partial text",
          partial,
        });
        source.push({
          type: "toolcall_end",
          contentIndex: 2,
          toolCall: call,
          partial,
        });
        options?.signal?.addEventListener("abort", () => source.end(partial), { once: true });
        return source;
      }
      const source = new AssistantMessageEventStream();
      attempt2Started.resolve();
      void attempt2Gate.promise.then(() => {
        const reply = fauxAssistantMessage([fauxText("Clean final answer")]);
        source.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "Clean final answer",
          partial: reply,
        });
        source.push({ type: "done", reason: "stop", message: reply });
        source.end(reply);
      });
      return source;
    },
    180,
    0,
  );
  const { harness, main } = await state.open();
  const submission = await main.submit({ type: "input", content: "stream then stall" }, context);
  await until(async () => {
    const live = await harness.snapshot(LiveDoc, main.id, context);
    return JSON.stringify(live?.generation?.message ?? "").includes("Abandoned partial text");
  });
  await attempt2Started.promise;
  const retryingLive = await harness.snapshot(LiveDoc, main.id, context);
  expect(retryingLive?.generation?.message).toBeUndefined();
  expect(retryingLive?.generation?.stallRetry).toEqual({ attempt: 2, maxAttempts: 5 });

  attempt2Gate.resolve();
  expect((await submission.wait(context)).status).toBe("done");
  expect(tool).not.toHaveBeenCalled();
  const entries = (await main.context(context)).entries;
  const serialized = JSON.stringify(entries);
  expect(serialized).toContain("Clean final answer");
  expect(serialized).not.toContain("Abandoned partial text");
  expect(serialized).not.toContain("Abandoned reasoning");
  expect(serialized).not.toContain("MUST NOT RUN");
  expect(
    entries.flatMap((entry) => entry.model ?? []).filter((message) => message.role === "assistant"),
  ).toHaveLength(1);
});

test("completed Turn 1 tool runs once even when Turn 2 stalls twice; sequential turns each get fresh retry budgets", async () => {
  const state = await fixture();
  const sideEffect = vi.fn(async (args: { step: string }) => ({
    output: [{ type: "text" as const, text: `executed:${args.step}` }],
  }));
  state.registry.install({
    name: "retry-tool-test",
    tools: [
      {
        name: "side_effect",
        description: "records execution count",
        parameters: {
          type: "object",
          properties: { step: { type: "string" } },
          required: ["step"],
        },
        execute: (args) => sideEffect(args as { step: string }),
      },
    ],
  });
  let turn1Calls = 0;
  let turn2Calls = 0;
  installTimeoutWrapper(
    state,
    (_model, request) => {
      const hasToolResult = request.messages.some((message) => message.role === "toolResult");
      if (!hasToolResult) {
        turn1Calls++;
        if (turn1Calls <= 2) return new AssistantMessageEventStream();
        return doneStream(
          fauxAssistantMessage([fauxToolCall("side_effect", { step: "once" })], {
            stopReason: "toolUse",
          }),
        );
      }
      turn2Calls++;
      if (turn2Calls <= 2) return new AssistantMessageEventStream();
      return doneStream(fauxAssistantMessage([fauxText("All done after single tool execution")]));
    },
    40,
    0,
  );
  const { main } = await state.open();
  const submission = await main.submit({ type: "input", content: "run once then finish" }, context);
  expect((await submission.wait(context)).status).toBe("done");
  expect(turn1Calls).toBe(3);
  expect(turn2Calls).toBe(3);
  expect(sideEffect).toHaveBeenCalledTimes(1);
  const messages = (await main.context(context)).entries.flatMap((entry) => entry.model ?? []);
  expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
  expect(messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [expect.objectContaining({ text: "All done after single tool execution" })],
  });
});

test("provider stalling after done before source.result() resolves retries cleanly without dispatching tools", async () => {
  const state = await fixture();
  const tool = vi.fn(async () => ({ output: [{ type: "text" as const, text: "ran" }] }));
  state.registry.install({
    name: "post-done-stall",
    tools: [
      {
        name: "never_dispatch",
        description: "should not run",
        parameters: { type: "object", properties: {} },
        execute: tool,
      },
    ],
  });
  let calls = 0;
  const hungResult = Promise.withResolvers<AssistantMessage>();
  installTimeoutWrapper(
    state,
    () => {
      calls++;
      if (calls === 1) {
        const source = new AssistantMessageEventStream();
        const completed = fauxAssistantMessage([fauxToolCall("never_dispatch", {})], {
          stopReason: "toolUse",
        });
        vi.spyOn(source, "result").mockReturnValue(hungResult.promise);
        queueMicrotask(() => source.push({ type: "done", reason: "toolUse", message: completed }));
        return source;
      }
      return doneStream(fauxAssistantMessage([fauxText("Safe second attempt")]));
    },
    40,
    0,
  );
  const { main } = await state.open();
  const submission = await main.submit({ type: "input", content: "stall after done" }, context);
  expect((await submission.wait(context)).status).toBe("done");
  hungResult.resolve(
    fauxAssistantMessage([fauxToolCall("never_dispatch", {})], { stopReason: "toolUse" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toBe(2);
  expect(tool).not.toHaveBeenCalled();
  expect(JSON.stringify((await main.context(context)).entries)).toContain("Safe second attempt");
});

test.each([
  {
    name: "safety refusal (stop)",
    response: () =>
      fauxAssistantMessage([fauxText("I cannot help with that request.")], { stopReason: "stop" }),
    expectedStatus: "done",
  },
  {
    name: "content_filter refusal error",
    response: () => ({
      ...fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "Response blocked by content filter",
      }),
      rawStopReason: "content_filter",
    }),
    expectedStatus: "unanswered",
  },
  {
    name: "provider 401 auth error",
    response: () =>
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "401 Unauthorized",
      }),
    expectedStatus: "unanswered",
  },
] as const)(
  "$name is never retried by the stall watchdog",
  async ({ response, expectedStatus }) => {
    const state = await fixture();
    let calls = 0;
    installTimeoutWrapper(
      state,
      () => {
        calls++;
        const message = response();
        const source = new AssistantMessageEventStream();
        queueMicrotask(() => {
          if (message.stopReason === "error") {
            source.push({ type: "error", reason: "error", error: message });
          } else {
            source.push({ type: "done", reason: "stop", message });
          }
          source.end(message);
        });
        return source;
      },
      40,
      0,
    );
    const { main } = await state.open();
    const result = await (
      await main.submit({ type: "input", content: "do not retry" }, context)
    ).wait(context);
    expect(result.status).toBe(expectedStatus);
    expect(calls).toBe(1);
  },
);

test("stopping during the retry delay stops immediately without starting the next attempt", async () => {
  const state = await fixture();
  let calls = 0;
  installTimeoutWrapper(
    state,
    () => {
      calls++;
      return new AssistantMessageEventStream();
    },
    30,
    5_000,
  );
  const { harness, main } = await state.open();
  const submission = await main.submit(
    { type: "input", content: "stop during retry wait" },
    context,
  );
  await until(
    async () =>
      (await harness.snapshot(LiveDoc, main.id, context))?.generation?.stallRetry?.attempt === 2,
  );
  const stopStarted = Date.now();
  await main.abort(context);
  await main.waitForIdle(context);
  expect(Date.now() - stopStarted).toBeLessThan(1_000);
  expect((await submission.wait(context)).status).toBe("unanswered");
  expect(calls).toBe(1);
  expect((await harness.snapshot(LiveDoc, main.id, context))?.generation).toBeUndefined();
});

test("reopening durable storage during retry wait does not resurrect an abandoned partial", async () => {
  const state = await fixture();
  let calls = 0;
  installTimeoutWrapper(
    state,
    (_model, _request, options) => {
      calls++;
      if (calls === 1) {
        const source = new AssistantMessageEventStream();
        const partial = fauxAssistantMessage([fauxText("Stale attempt one text")]);
        source.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "Stale attempt one text",
          partial,
        });
        options?.signal?.addEventListener("abort", () => source.end(partial), { once: true });
        return source;
      }
      return doneStream(fauxAssistantMessage([fauxText("After restart reply")]));
    },
    180,
    5_000,
  );
  let { harness, main } = await state.open();
  await main.submit({ type: "input", content: "restart mid-retry" }, context);
  await until(async () =>
    JSON.stringify(
      (await harness.snapshot(LiveDoc, main.id, context))?.generation?.message ?? "",
    ).includes("Stale attempt one text"),
  );
  await until(
    async () =>
      (await harness.snapshot(LiveDoc, main.id, context))?.generation?.stallRetry?.attempt === 2,
  );
  expect((await harness.snapshot(LiveDoc, main.id, context))?.generation?.message).toBeUndefined();

  await harness.close(context);
  ({ harness, main } = await state.open());
  await main.waitForIdle(context);
  const serialized = JSON.stringify((await main.context(context)).entries);
  expect(serialized).toContain("After restart reply");
  expect(serialized).not.toContain("Stale attempt one text");
});

test("workers, cron jobs and main with running children all retry stalled streams cleanly", async () => {
  const state = await fixture();
  const childRelease = Promise.withResolvers<void>();
  const childToolEntered = Promise.withResolvers<void>();
  state.registry.install({
    name: "hold-child-tool",
    tools: [
      {
        name: "hold_child",
        description: "waits until released",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          childToolEntered.resolve();
          await childRelease.promise;
          return { output: [{ type: "text" as const, text: "child tool finished" }] };
        },
      },
    ],
  });
  let workerTurn1Attempts = 0;
  let workerTurn2Attempts = 0;
  let cronAttempts = 0;
  let mainAfterChildAttempts = 0;
  installTimeoutWrapper(
    state,
    (_model, request) => {
      const prompt = JSON.stringify(request.messages);
      if (prompt.includes("Started. Session ID:")) {
        mainAfterChildAttempts++;
        if (mainAfterChildAttempts <= 2) return new AssistantMessageEventStream();
        return doneStream(fauxAssistantMessage([fauxText("Main recovered while child runs")]));
      }
      if (prompt.includes("cron-heartbeat-prompt")) {
        cronAttempts++;
        if (cronAttempts <= 2) return new AssistantMessageEventStream();
        return doneStream(fauxAssistantMessage([fauxText("Cron recovered on third attempt")]));
      }
      if (prompt.includes("worker-child-prompt")) {
        if (prompt.includes("child tool finished")) {
          workerTurn2Attempts++;
          if (workerTurn2Attempts <= 2) return new AssistantMessageEventStream();
          return doneStream(fauxAssistantMessage([fauxText("Worker recovered on third attempt")]));
        }
        workerTurn1Attempts++;
        if (workerTurn1Attempts <= 2) return new AssistantMessageEventStream();
        return doneStream(
          fauxAssistantMessage([fauxToolCall("hold_child", {})], { stopReason: "toolUse" }),
        );
      }
      if (prompt.includes("launch child")) {
        return doneStream(
          fauxAssistantMessage(
            [fauxToolCall("subagent", { action: "run", prompt: "worker-child-prompt" })],
            { stopReason: "toolUse" },
          ),
        );
      }
      return doneStream(fauxAssistantMessage([fauxText("Ack")]));
    },
    45,
    0,
  );
  const { main } = await state.open();
  try {
    const mainSub = await main.submit({ type: "input", content: "launch child" }, context);
    await childToolEntered.promise;
    expect((await mainSub.wait(context)).status).toBe("done");
    expect(mainAfterChildAttempts).toBe(3);
    expect(await state.orchestration.listRunning()).toHaveLength(1);

    const now = Date.now();
    await state.orchestration.importJob({
      id: "heartbeat-retry",
      title: "Heartbeat",
      workspaceId: "test",
      prompt: "cron-heartbeat-prompt",
      delivery: "direct",
      enabled: true,
      schedule: { kind: "every", every: "1m", everyMs: 60_000 },
      nextAt: now - 1000,
      createdAt: now - 2000,
      updatedAt: now - 2000,
    });
    await state.orchestration.tick();
    await until(
      async () =>
        (await state.orchestration.listRunLogs("heartbeat-retry"))[0]?.status === "completed",
    );
    expect(cronAttempts).toBe(3);
    expect(await state.orchestration.listRunning()).toHaveLength(1);

    childRelease.resolve();
    await until(async () => (await state.orchestration.listRunning()).length === 0);
    expect(workerTurn1Attempts).toBe(3);
    expect(workerTurn2Attempts).toBe(3);
  } finally {
    childRelease.resolve();
  }
});

test("real Codex WebSocket closes stalled connection and succeeds on a fresh retry connection", async () => {
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(ws, "listening");
  const address = ws.address() as { port: number };
  let connections = 0;
  const closedFirst = Promise.withResolvers<void>();
  ws.on("connection", (peer) => {
    const index = ++connections;
    peer.once("close", () => {
      if (index === 1) closedFirst.resolve();
    });
    peer.once("message", () => {
      peer.send(JSON.stringify({ type: "response.created", response: { id: `resp_${index}` } }));
      if (index === 1) return;
      peer.send(
        JSON.stringify({
          type: "response.output_item.added",
          sequence_number: 1,
          output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", content: [] },
        }),
      );
      peer.send(
        JSON.stringify({
          type: "response.content_part.added",
          sequence_number: 2,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "" },
        }),
      );
      peer.send(
        JSON.stringify({
          type: "response.output_text.delta",
          sequence_number: 3,
          output_index: 0,
          content_index: 0,
          delta: "Fresh WebSocket reply",
        }),
      );
      peer.send(
        JSON.stringify({
          type: "response.completed",
          sequence_number: 4,
          response: {
            id: `resp_${index}`,
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_1",
                role: "assistant",
                content: [{ type: "output_text", text: "Fresh WebSocket reply" }],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 3, total_tokens: 4 },
          },
        }),
      );
    });
  });

  const directory = await mkdtemp(join(tmpdir(), "batty-codex-ws-retry-"));
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("BATTY_PROVIDER_AUTH_PATH", join(directory, "auth.json"));
  let runtime: Runtime | undefined;
  try {
    const work = join(directory, "work");
    await Promise.all([
      mkdir(join(directory, ".batty", "skills"), { recursive: true }),
      mkdir(join(work, ".batty", "skills"), { recursive: true }),
    ]);
    await writeStoredOptions(directory, {
      workspacesRoots: [directory],
      assistantWorkspaceId: "work",
      webPushSubject: "mailto:test@example.com",
    });
    const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
    const provider = fauxProvider({
      api: "openai-codex-responses",
      provider: "openai-codex",
      models: [{ id: "ws-retry-fixture" }],
    });
    provider.provider.streamSimple = (model, request, options: SimpleStreamOptions | undefined) =>
      codexStream(
        {
          ...model,
          api: "openai-codex-responses",
          provider: "openai-codex",
          baseUrl: `http://127.0.0.1:${address.port}`,
        },
        normalizeContext(request),
        { ...options, transport: "websocket", apiKey },
      );
    const originalOpen = Harness.open;
    vi.spyOn(Harness, "open").mockImplementationOnce((storage, options, ctx) => {
      const settings =
        typeof options.settings === "function" ? options.settings() : options.settings;
      return originalOpen(
        storage,
        {
          ...options,
          settings: {
            ...settings,
            stream: { ...settings?.stream, timeoutMs: 120, stallRetryDelayMs: 20 },
          },
        },
        ctx,
      );
    });
    runtime = await Runtime.open(
      {
        ...(await loadConfig(directory)),
        selfPath: work,
        defaultProvider: "openai-codex",
        defaultModel: "ws-retry-fixture",
        defaultThinkingLevel: "off",
      },
      {
        resume: false,
        beforeStart: ({ models }) => models.registerNativeProvider(provider.provider),
      },
    );
    const submission = await runtime.main.submit(
      { type: "input", content: "retry websocket" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    await closedFirst.promise;
    expect(connections).toBe(2);
    const state = await runtime.state();
    expect(state.streamRetry).toBeNull();
    expect(state.runFailure).toBeNull();
    expect(state.messages.at(-1)).toMatchObject({
      role: "assistant",
      blocks: [expect.objectContaining({ text: "Fresh WebSocket reply" })],
    });
  } finally {
    if (runtime) await runtime.close();
    for (const peer of ws.clients) peer.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "SQLite reopen preserves the five-attempt cap (fifth already dispatched: %s)",
  async (dispatched) => {
    const state = await fixture();
    const beforeRequestCalls = vi.fn();
    state.registry.install({
      name: "before-request-counter",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async () => {
            beforeRequestCalls();
            return undefined;
          },
        }),
      ],
    });
    let providerCalls = 0;
    const wrapped = recoverNetwork(
      withModelStreamTimeout(() => {
        providerCalls++;
        return new AssistantMessageEventStream();
      }),
      { online: async () => true },
    );
    state.models.streamSimple = (model, request, options) =>
      wrapped(model, request, { ...options, timeoutMs: 30 });
    const originalOpen = Harness.open;
    vi.spyOn(Harness, "open").mockImplementation((storage, options, ctx) => {
      const settings =
        typeof options.settings === "function" ? options.settings() : options.settings;
      return originalOpen(
        storage,
        {
          ...options,
          settings: {
            ...settings,
            retry: { enabled: true, maxRetries: 3, baseDelayMs: 10 },
            stream: { ...settings?.stream, timeoutMs: 30, stallRetryDelayMs: 250 },
          },
        },
        ctx,
      );
    });

    let { harness, main } = await state.open();
    await main.submit({ type: "input", content: "cap across restart" }, context);
    await until(
      async () =>
        (await harness.snapshot(LiveDoc, main.id, context))?.generation?.stallRetry?.attempt === 5,
    );
    expect(providerCalls).toBe(4);
    expect(beforeRequestCalls).toHaveBeenCalledTimes(1);
    if (dispatched) {
      await until(async () => providerCalls === 5);
    }
    await harness.close(context);
    ({ harness, main } = await state.open());
    await main.waitForIdle(context);

    expect(providerCalls).toBe(5);
    expect(beforeRequestCalls).toHaveBeenCalledTimes(dispatched ? 1 : 2);
    const live = await harness.snapshot(LiveDoc, main.id, context);
    expect(live?.run).toBeUndefined();
    expect(live?.runFailure).toMatchObject(
      dispatched
        ? { reason: "interrupted", detail: expect.stringContaining("being retried") }
        : { reason: "model_error", detail: expect.stringContaining("(after 5 attempts)") },
    );
  },
);

test("real Codex WebSocket refusal that stalls before completion is preserved", async () => {
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(ws, "listening");
  const { port } = ws.address() as { port: number };
  ws.on("connection", (peer) => {
    peer.once("message", () => {
      for (const [sequence_number, event] of [
        { type: "response.created", response: { id: "resp_refusal" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_refusal", role: "assistant", content: [] },
        },
        {
          type: "response.content_part.added",
          output_index: 0,
          content_index: 0,
          part: { type: "refusal", refusal: "" },
        },
        {
          type: "response.refusal.delta",
          output_index: 0,
          content_index: 0,
          delta: "I cannot assist with that.",
        },
      ].entries())
        peer.send(JSON.stringify({ ...event, sequence_number }));
    });
  });
  const state = await fixture();
  await state.open();
  const model = state.models.getModel("faux", "faux-1")!;
  const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
  try {
    vi.useFakeTimers();
    const response = withModelStreamTimeout((_model, request, options) =>
      codexStream(
        {
          ...model,
          api: "openai-codex-responses",
          provider: "openai-codex",
          baseUrl: `http://127.0.0.1:${port}`,
        },
        normalizeContext(request),
        { ...options, transport: "websocket", apiKey },
      ),
    )(model, { messages: [] });
    for await (const event of response)
      if (event.type === "text_delta" && event.delta === "I cannot assist with that.") break;
    await vi.advanceTimersByTimeAsync(MODEL_STREAM_IDLE_TIMEOUT_MS);
    expect(await response.result()).toMatchObject({
      stopReason: "error",
      rawStopReason: "refusal",
      content: [{ type: "text", text: "I cannot assist with that." }],
    });
  } finally {
    vi.useRealTimers();
    for (const peer of ws.clients) peer.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
  }
});
