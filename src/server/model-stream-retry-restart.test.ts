import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { doneStream, installTimeoutWrapper } from "./model-stream-retry-test-fixture";
import { fixture, until } from "./orchestration-test-fixture";

const FAST_RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 10 };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each([2, 3, 4, 5])(
  "SQLite reopen resumes an interrupted dispatched watchdog retry (attempt %i/5) in the same generation and finishes",
  async (interruptAt) => {
    const state = await fixture();
    let providerCalls = 0;
    const providerSessions = new Set<string>();
    const targetDispatched = Promise.withResolvers<void>();
    installTimeoutWrapper(
      state,
      (_model, _request, options) => {
        providerCalls++;
        expect(options?.sessionId).toBeTruthy();
        providerSessions.add(options!.sessionId!);
        if (providerCalls < interruptAt) return new AssistantMessageEventStream();
        if (providerCalls === interruptAt) {
          targetDispatched.resolve();
          return new AssistantMessageEventStream();
        }
        return doneStream(fauxAssistantMessage([fauxText(`Recovered attempt ${interruptAt}`)]));
      },
      () => (providerCalls === interruptAt - 1 ? 5_000 : 30),
      0,
      undefined,
      FAST_RETRY,
    );

    let { harness, main } = await state.open();
    await main.submit({ type: "input", content: `interrupt on ${interruptAt}` }, context);
    await targetDispatched.promise;
    const taskBefore = (await harness.snapshot(LiveDoc, main.id, context))?.run?.taskId;
    expect(taskBefore).toBeDefined();
    expect(providerCalls).toBe(interruptAt);

    await harness.close(context);
    ({ harness, main } = await state.open());
    await main.waitForIdle(context);

    expect(providerCalls).toBe(interruptAt + 1);
    expect(providerSessions.size).toBe(1);
    const live = await harness.snapshot(LiveDoc, main.id, context);
    expect(live?.run).toBeUndefined();
    expect(live?.runFailure).toBeUndefined();
    const generationTasks = await harness.commit(
      (tx) => tx.scanTasks({ conversationId: main.id, kind: "pi.generation" }, 10),
      context,
    );
    expect(generationTasks.items.map((task) => task.id)).toEqual([taskBefore]);
    expect(JSON.stringify((await main.context(context)).entries)).toContain(
      `Recovered attempt ${interruptAt}`,
    );

    // Reopening after the committed answer does not replay or duplicate the model call.
    await harness.close(context);
    ({ harness, main } = await state.open());
    await main.waitForIdle(context);
    expect(providerCalls).toBe(interruptAt + 1);
  },
);

test("SQLite reopen during dispatched attempt 5 keeps the stall counter so a subsequent stall fails without a 7th call", async () => {
  const state = await fixture();
  let providerCalls = 0;
  const fifthDispatched = Promise.withResolvers<void>();
  installTimeoutWrapper(
    state,
    () => {
      providerCalls++;
      if (providerCalls === 5) fifthDispatched.resolve();
      return new AssistantMessageEventStream();
    },
    () => (providerCalls === 4 ? 5_000 : 30),
    0,
    undefined,
    FAST_RETRY,
  );

  let { harness, main } = await state.open();
  await main.submit({ type: "input", content: "stall even after reopen" }, context);
  await fifthDispatched.promise;
  expect(providerCalls).toBe(5);

  await harness.close(context);
  ({ harness, main } = await state.open());
  await main.waitForIdle(context);

  expect(providerCalls).toBe(6);
  const live = await harness.snapshot(LiveDoc, main.id, context);
  expect(live?.run).toBeUndefined();
  expect(live?.runFailure).toMatchObject({
    reason: "model_error",
    detail: expect.stringContaining("(after 5 attempts)"),
  });
});

test("SQLite reopen during queued retry wait before attempt 5 dispatches uses the exact 5th attempt", async () => {
  const state = await fixture();
  let providerCalls = 0;
  installTimeoutWrapper(
    state,
    () => {
      providerCalls++;
      if (providerCalls < 5) return new AssistantMessageEventStream();
      return doneStream(fauxAssistantMessage([fauxText("Completed on queued 5th attempt")]));
    },
    30,
    250,
    undefined,
    FAST_RETRY,
  );

  let { harness, main } = await state.open();
  await main.submit({ type: "input", content: "reopen before 5th dispatch" }, context);
  await until(
    async () =>
      (await harness.snapshot(LiveDoc, main.id, context))?.generation?.stallRetry?.attempt === 5,
  );
  expect(providerCalls).toBe(4);

  await harness.close(context);
  ({ harness, main } = await state.open());
  await main.waitForIdle(context);

  expect(providerCalls).toBe(5);
  expect(JSON.stringify((await main.context(context)).entries)).toContain(
    "Completed on queued 5th attempt",
  );
});

test("SQLite reopen during dispatched attempt 2 preserves the remaining watchdog budget instead of resetting to 1", async () => {
  const state = await fixture();
  let providerCalls = 0;
  const secondDispatched = Promise.withResolvers<void>();
  installTimeoutWrapper(
    state,
    () => {
      providerCalls++;
      if (providerCalls === 2) secondDispatched.resolve();
      return new AssistantMessageEventStream();
    },
    () => (providerCalls === 1 ? 5_000 : 30),
    0,
    undefined,
    FAST_RETRY,
  );

  let { harness, main } = await state.open();
  await main.submit({ type: "input", content: "preserve stall budget" }, context);
  await secondDispatched.promise;
  expect(providerCalls).toBe(2);

  await harness.close(context);
  ({ harness, main } = await state.open());
  await main.waitForIdle(context);

  // Calls 1–2 before restart, then resumed attempt 2 + watchdog retries 3, 4, 5 = 6 total (not 7).
  expect(providerCalls).toBe(6);
  expect((await harness.snapshot(LiveDoc, main.id, context))?.runFailure).toMatchObject({
    reason: "model_error",
    detail: expect.stringContaining("(after 5 attempts)"),
  });
});

test("cron run interrupted on dispatched attempt 5 resumes the same run, task and provider session without duplicates", async () => {
  const state = await fixture();
  let cronCalls = 0;
  const cronSessions = new Set<string>();
  const fifthDispatched = Promise.withResolvers<void>();
  installTimeoutWrapper(
    state,
    (_model, _request, options) => {
      cronCalls++;
      expect(options?.sessionId).toBeTruthy();
      cronSessions.add(options!.sessionId!);
      if (cronCalls < 5) return new AssistantMessageEventStream();
      if (cronCalls === 5) {
        fifthDispatched.resolve();
        return new AssistantMessageEventStream();
      }
      return doneStream(fauxAssistantMessage([fauxText("Heartbeat completed after restart")]));
    },
    () => (cronCalls === 4 ? 5_000 : 30),
    0,
    undefined,
    FAST_RETRY,
  );

  let { harness } = await state.open();
  const now = Date.now();
  await state.orchestration.importJob({
    id: "heartbeat-restart",
    title: "Heartbeat",
    workspaceId: "test",
    prompt: "Check heartbeat status",
    delivery: "direct",
    enabled: true,
    schedule: { kind: "every", every: "30m", everyMs: 30 * 60_000 },
    nextAt: now - 1_000,
    createdAt: now - 2_000,
    updatedAt: now - 2_000,
  });
  await state.orchestration.tick();
  await fifthDispatched.promise;
  const activeBefore = (await state.orchestration.listRunLogs("heartbeat-restart"))[0];
  expect(activeBefore).toMatchObject({ status: "running" });
  expect(cronCalls).toBe(5);

  await harness.close(context);
  ({ harness } = await state.open());
  harness.resume();
  await until(
    async () =>
      (await state.orchestration.listRunLogs("heartbeat-restart"))[0]?.status === "completed",
  );

  const runs = await state.orchestration.listRunLogs("heartbeat-restart");
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    id: activeBefore!.id,
    taskId: activeBefore!.taskId,
    sessionId: activeBefore!.sessionId,
    status: "completed",
  });
  expect(cronCalls).toBe(6);
  expect(cronSessions.size).toBe(1);
});

test("SQLite reopen during Turn 2 dispatched attempt 5 neither replays committed Turn 1 tools nor executes incomplete tool frames", async () => {
  const state = await fixture();
  const committedTool = vi.fn(async (args: { step: string }) => ({
    output: [{ type: "text" as const, text: `done:${args.step}` }],
  }));
  const incompleteTool = vi.fn(async () => ({
    output: [{ type: "text" as const, text: "MUST NOT RUN" }],
  }));
  state.registry.install({
    name: "restart-tool-boundary",
    tools: [
      {
        name: "committed_effect",
        description: "runs once in turn 1",
        parameters: {
          type: "object",
          properties: { step: { type: "string" } },
          required: ["step"],
        },
        execute: (args) => committedTool(args as { step: string }),
      },
      {
        name: "incomplete_effect",
        description: "must never run from an interrupted stream",
        parameters: { type: "object", properties: {} },
        execute: incompleteTool,
      },
    ],
  });

  let turn2Calls = 0;
  let resumedRequestSerialized = "";
  const partialCommitted = Promise.withResolvers<void>();
  installTimeoutWrapper(
    state,
    (_model, request, options) => {
      const hasToolResult = request.messages.some((message) => message.role === "toolResult");
      if (!hasToolResult) {
        return doneStream(
          fauxAssistantMessage([fauxToolCall("committed_effect", { step: "once" })], {
            stopReason: "toolUse",
          }),
        );
      }
      turn2Calls++;
      if (turn2Calls < 5) return new AssistantMessageEventStream();
      if (turn2Calls === 5) {
        const source = new AssistantMessageEventStream();
        const call = fauxToolCall("incomplete_effect", {});
        const partial = fauxAssistantMessage([fauxText("Interrupted partial"), call]);
        source.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "Interrupted partial",
          partial,
        });
        source.push({
          type: "toolcall_start",
          contentIndex: 1,
          partial,
        });
        source.push({
          type: "toolcall_delta",
          contentIndex: 1,
          delta: "{",
          partial,
        });
        partialCommitted.resolve();
        options?.signal?.addEventListener("abort", () => source.end(partial), { once: true });
        return source;
      }
      resumedRequestSerialized = JSON.stringify(
        request.messages.filter((message) => message.role !== "system"),
      );
      return doneStream(fauxAssistantMessage([fauxText("Turn 2 finished cleanly")]));
    },
    () => (turn2Calls === 4 ? 5_000 : 30),
    0,
    undefined,
    FAST_RETRY,
  );

  let { harness, main } = await state.open();
  await main.submit({ type: "input", content: "run tool then restart on turn 2" }, context);
  await partialCommitted.promise;
  await until(async () => {
    const serialized = JSON.stringify(
      (await harness.snapshot(LiveDoc, main.id, context))?.generation?.message ?? "",
    );
    return serialized.includes("Interrupted partial") && serialized.includes("incomplete_effect");
  });
  expect(committedTool).toHaveBeenCalledTimes(1);
  expect(turn2Calls).toBe(5);

  await harness.close(context);
  ({ harness, main } = await state.open());
  await main.waitForIdle(context);

  expect(committedTool).toHaveBeenCalledTimes(1);
  expect(incompleteTool).not.toHaveBeenCalled();
  expect(turn2Calls).toBe(6);
  expect(resumedRequestSerialized).toContain("done:once");
  expect(resumedRequestSerialized).not.toContain("Interrupted partial");
  expect(resumedRequestSerialized).not.toContain("incomplete_effect");
  const messages = (await main.context(context)).entries.flatMap((entry) => entry.model ?? []);
  expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
  expect(messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [expect.objectContaining({ text: "Turn 2 finished cleanly" })],
  });
});

test.each([
  {
    name: "raw refusal event without any normalized partial",
    rawEvent: {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "refusal", refusal: "" },
    },
    emitTextDelta: false,
  },
  {
    name: "refusal delta followed by normalized text",
    rawEvent: {
      type: "response.refusal.delta",
      output_index: 0,
      content_index: 0,
      delta: "I cannot assist with that.",
    },
    emitTextDelta: true,
  },
])(
  "SQLite reopen does not resend a provider refusal already signaled on watchdog retry ($name)",
  async ({ rawEvent, emitTextDelta }) => {
    const state = await fixture();
    let providerCalls = 0;
    installTimeoutWrapper(
      state,
      (model, _request, options) => {
        providerCalls++;
        if (providerCalls === 1) return new AssistantMessageEventStream();
        const source = new AssistantMessageEventStream();
        const partial = fauxAssistantMessage([fauxText("I cannot assist with that.")]);
        queueMicrotask(() => {
          void options?.onProviderStreamEvent?.(rawEvent, model);
          if (emitTextDelta) {
            source.push({
              type: "text_delta",
              contentIndex: 0,
              delta: "I cannot assist with that.",
              partial,
            });
          }
        });
        options?.signal?.addEventListener("abort", () => source.end(partial), { once: true });
        return source;
      },
      () => (providerCalls === 1 ? 5_000 : 30),
      0,
      undefined,
      FAST_RETRY,
    );

    let { harness, main } = await state.open();
    await main.submit({ type: "input", content: "refused mid-stream" }, context);
    await until(
      async () => (await harness.snapshot(LiveDoc, main.id, context))?.generation?.refusal === true,
    );
    expect(providerCalls).toBe(2);

    await harness.close(context);
    ({ harness, main } = await state.open());
    await main.waitForIdle(context);

    expect(providerCalls).toBe(2);
    const live = await harness.snapshot(LiveDoc, main.id, context);
    expect(live?.run).toBeUndefined();
    expect(live?.runFailure).toMatchObject({
      reason: "interrupted",
      detail: expect.stringContaining("refusal"),
    });
  },
);

test("unclean crash during dispatched attempt 5 recovers via native interrupted retry without resetting stallAttempt", async () => {
  const state = await fixture();
  let providerCalls = 0;
  const fifthDispatched = Promise.withResolvers<void>();
  installTimeoutWrapper(
    state,
    () => {
      providerCalls++;
      if (providerCalls < 5) return new AssistantMessageEventStream();
      if (providerCalls === 5) {
        fifthDispatched.resolve();
        return new AssistantMessageEventStream();
      }
      return doneStream(fauxAssistantMessage([fauxText("Recovered after unclean crash")]));
    },
    () => (providerCalls === 4 ? 5_000 : 30),
    0,
    undefined,
    FAST_RETRY,
  );

  let { harness, main } = await state.open();
  await main.submit({ type: "input", content: "crash on 5th" }, context);
  await fifthDispatched.promise;
  const taskBefore = (await harness.snapshot(LiveDoc, main.id, context))?.run?.taskId;
  expect(taskBefore).toBeDefined();
  expect(providerCalls).toBe(5);

  await harness.close(context);
  // Simulate an unclean crash (SIGKILL) where close() could not revert running -> pending.
  const db = new DatabaseSync(join(state.directory, "session.sqlite"));
  try {
    db.prepare(
      "UPDATE tasks SET status = 'running', record = json_set(record, '$.state.status', 'running') WHERE id = ?",
    ).run(taskBefore!);
  } finally {
    db.close();
  }

  ({ harness, main } = await state.open());
  await main.waitForIdle(context);

  expect(providerCalls).toBe(6);
  const live = await harness.snapshot(LiveDoc, main.id, context);
  expect(live?.run).toBeUndefined();
  expect(live?.runFailure).toBeUndefined();
  expect(JSON.stringify((await main.context(context)).entries)).toContain(
    "Recovered after unclean crash",
  );
});
