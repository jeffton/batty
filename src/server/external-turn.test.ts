import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  LiveDoc,
  ToolTask,
  type Conversation,
  type ExternalTurnRequest,
  type ExternalTurnRunner,
  type Extension,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Type } from "typebox";
import { externalPrompt } from "./external-prompt";
import { createOrchestration } from "./orchestration";
import { cleanup } from "./test-cleanup";

const model = { provider: "antigravity", modelId: "test-model" };
const image = { type: "image", data: "aA==", mimeType: "image/png" } as const;

async function fixture(
  run: ExternalTurnRunner["run"],
  extensions: readonly Extension[] = [],
  withOrchestration = false,
  restartOnImage?: true,
) {
  const directory = await mkdtemp(join(tmpdir(), "batty-external-turn-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const registry = createRegistry();
  for (const extension of extensions) registry.install(extension);
  const errors: unknown[] = [];
  const orchestration = withOrchestration
    ? createOrchestration({
        onError: (error) => {
          errors.push(error);
        },
        workspaces: [
          {
            id: "external",
            path: directory,
            label: "External",
            kind: "workspace",
            isPinned: false,
            isAssistant: true,
          },
        ],
      })
    : undefined;
  if (orchestration) registry.install(orchestration.extension);
  const faux = fauxProvider({ models: [{ id: "native" }] });
  faux.setResponses([fauxAssistantMessage("Native Pi answer")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const open = async () => {
    const harness = await Harness.open(
      await openNodeSqliteStorage(join(directory, "session.sqlite")),
      {
        registry,
        models,
        externalTurn: {
          matches: (selected) => selected.provider === model.provider,
          run,
          restartOnImage,
        },
        settings: {
          retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
          progress: { partialIntervalMs: 1 },
        },
      },
      context,
    );
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      orchestration?.close();
      await harness.close(context);
    };
    cleanup.push(close);
    const main = await harness.root(context, {
      agent: { model, cwd: directory, instructions: "External instructions" },
    });
    await orchestration?.bind(harness, main);
    return { harness, main, close };
  };
  return { open, directory, errors };
}

async function submit(conversation: Conversation, content: string) {
  return conversation.submit({ type: "input", content }, context);
}

function stopWhenAborted(signal: AbortSignal) {
  return delay(60_000, undefined, { signal, ref: false });
}

test("external turns get prepared context, write ordered native tool history and stream live", async () => {
  const calls: ExternalTurnRequest[] = [];
  const hooks: string[] = [];
  const extension = defineExtension({
    name: "external-context-fixture",
    tools: [
      defineTool({
        name: "echo",
        description: "Return an image and text",
        parameters: Type.Object({ value: Type.String() }),
        execute: async ({ value }) => ({
          output: [{ type: "text", text: value }, image],
        }),
      }),
    ],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: ({ messages }) => ({
          messages: messages.map((message) =>
            message.role === "user" && message.content === "First"
              ? { ...message, content: [{ type: "text", text: "Projected" }, image] }
              : message,
          ),
        }),
        afterResponse: (message) => {
          hooks.push(message.stopReason);
        },
        afterTools: () => {
          hooks.push("afterTools");
          return undefined;
        },
        afterRun: () => {
          hooks.push("afterRun");
          return undefined;
        },
      }),
    ],
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const f = await fixture(
    async (request) => {
      calls.push(request);
      if (calls.length > 1) {
        request.emitText("Next answer");
        return;
      }
      request.emitText("Private thought", "thought");
      request.emitText("Before tool");
      started.resolve();
      await Promise.race([finish.promise, stopWhenAborted(request.signal)]);
      const pendingTool = request.callTool("echo", { value: "Hello" });
      request.emitText("After call, ");
      const tool = await pendingTool;
      if (tool.result.isError) throw new Error(JSON.stringify(tool.result));
      expect(tool.result.content).toEqual([{ type: "text", text: "Hello" }, image]);
      request.emitText("Answer");
      return {
        sessionId: "vendor-session",
        contextKey: "context-v1",
        contextUsage: { used: 123, size: 1024 },
        stopReason: "length",
      };
    },
    [extension],
  );
  const { main, harness } = await f.open();
  const first = await submit(main, "First");
  await started.promise;
  await expect
    .poll(
      async () => (await harness.snapshot(LiveDoc, main.id, context))?.generation?.message?.content,
    )
    .toEqual([
      { type: "thinking", thinking: "Private thought" },
      { type: "text", text: "Before tool" },
    ]);
  const next = await submit(main, "Second");
  finish.resolve();
  expect(await first.wait(context)).toMatchObject({ status: "done" });
  expect(await next.wait(context)).toMatchObject({ status: "done" });
  await main.waitForIdle(context);
  expect(calls.map(({ model }) => model)).toEqual([model, model]);
  expect(calls[0]?.cwd).toBe(f.directory);
  expect(calls[0]?.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        content: [{ type: "text", text: "Projected" }, image],
      }),
    ]),
  );
  expect(calls[0]?.tools.map(({ name }) => name)).toContain("echo");
  expect(calls[1]?.previousAnswer).toMatchObject({
    externalSessionId: "vendor-session",
    externalCwd: f.directory,
    externalContextKey: "context-v1",
    externalContextUsage: { used: 123, size: 1024 },
    stopReason: "length",
  });
  expect(hooks).toEqual(["toolUse", "afterTools", "length", "afterRun", "stop", "afterRun"]);

  const { messages } = await main.context(context);
  const firstTurn = messages.filter((message) => message.role !== "system").slice(0, 4);
  expect(firstTurn.map(({ role }) => role)).toEqual([
    "user",
    "assistant",
    "toolResult",
    "assistant",
  ]);
  expect(firstTurn[1]).toMatchObject({
    content: [
      { type: "thinking" },
      { type: "text", text: "Before tool" },
      { type: "toolCall", name: "echo" },
    ],
  });
  expect(firstTurn[2]).toMatchObject({
    toolName: "echo",
    content: [{ type: "text", text: "Hello" }, image],
  });
  expect(firstTurn[3]).toMatchObject({ content: [{ type: "text", text: "After call, Answer" }] });

  await main.configure({ model: { provider: "faux", modelId: "native" } }, context);
  expect(await (await submit(main, "Native")).wait(context)).toMatchObject({ status: "done" });
  expect(calls).toHaveLength(2);
  expect((await main.context(context)).messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: "Native Pi answer" }],
  });
});

test.each(["continue", "await", "abort"] as const)(
  "a committed image starts a fresh prompt unless native control wins: %s",
  async (mode) => {
    const effects: string[] = [];
    const turns: ExternalTurnRequest[] = [];
    const receipt = Promise.withResolvers<string>();
    const cancelled = new Error("old transport cancelled");
    const extension = defineExtension({
      name: "external-image-boundary",
      tools: [
        defineTool({
          name: "capture",
          description: "Capture one image and record the effect",
          parameters: Type.Object({}),
          execute: async () => {
            effects.push("captured");
            return {
              output: [{ type: "text", text: "Captured once" }, image],
              ...(mode === "await" ? { control: { terminate: true } } : {}),
            };
          },
        }),
      ],
    });
    let continuation: Awaited<ReturnType<typeof externalPrompt>> | undefined;
    const f = await fixture(
      async (request) => {
        turns.push(request);
        if (turns.length === 1) {
          const connection = new AbortController();
          const { result, terminate } = await request.callTool("capture", {}, connection.signal);
          if (!terminate || result.isError) {
            const error = new Error("Image boundary did not settle");
            receipt.reject(error);
            throw error;
          }
          connection.abort(cancelled);
          receipt.resolve(result.toolCallId);
          if (mode === "abort") await stopWhenAborted(request.signal);
          throw cancelled;
        }
        continuation = await externalPrompt(
          request.messages,
          request.previousAnswer,
          request.model.modelId,
          request.cwd!,
        );
        request.emitText("I saw the image");
      },
      [extension],
      false,
      true,
    );
    const { main, harness } = await f.open();
    const submitted = await submit(main, "Capture and examine this");
    const toolCallId = await receipt.promise;
    if (mode === "abort") await main.abort(context);
    const settled = await submitted.wait(context);
    await main.waitForIdle(context);

    const imageReceipts = (await main.context(context)).messages.filter(
      (message) => message.role === "toolResult",
    );
    expect(imageReceipts).toEqual([
      expect.objectContaining({
        toolCallId,
        toolName: "capture",
        isError: false,
        content: [{ type: "text", text: "Captured once" }, image],
      }),
    ]);
    expect(effects).toEqual(["captured"]);
    const failure = (await harness.snapshot(LiveDoc, main.id, context))?.runFailure;
    if (mode === "abort") expect(failure?.reason).toBe("aborted");
    else expect(failure).toBeUndefined();

    if (mode !== "continue") {
      expect(turns).toHaveLength(1);
      expect(settled).toMatchObject(
        mode === "await" ? { status: "done" } : { status: "unanswered", reason: "aborted" },
      );
      return;
    }
    expect(settled).toMatchObject({ status: "done" });
    expect(turns).toHaveLength(2);
    expect(turns[1]?.first).toBe(turns[0]?.first);
    expect(turns[1]?.taskId).not.toBe(turns[0]?.taskId);
    expect(turns[1]?.previousAnswer).toMatchObject({ stopReason: "toolUse" });
    expect(continuation?.sessionId).toBeUndefined();
    expect(continuation?.prompt.at(-1)).toEqual(image);
    const prompt = JSON.stringify(continuation?.prompt);
    expect(prompt).toContain("Capture and examine this");
    expect(prompt).toContain(toolCallId);
    expect(prompt).toContain("Captured once");
    expect((await main.context(context)).messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I saw the image" }],
    });
  },
);

test("request projection cannot expose blocked tools or restore hidden tools", async () => {
  const effects: string[] = [];
  const tool = (name: string) =>
    defineTool({
      name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => {
        effects.push(name);
        return { output: [] };
      },
    });
  const kept = tool("kept");
  const hidden = tool("hidden");
  const introduced = tool("introduced");
  const extension = defineExtension({
    name: "external-tool-projection",
    tools: [kept, hidden, introduced],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: ({ messages }) => ({
          messages: messages.map((message) =>
            message.role === "system" && message.toolsAdded
              ? {
                  ...message,
                  toolsAdded: [
                    ...message.toolsAdded.filter(({ name }) => name !== "hidden"),
                    introduced,
                  ],
                }
              : message,
          ),
        }),
      }),
    ],
  });
  let names: string[] = [];
  const outcomes: boolean[] = [];
  const f = await fixture(
    async ({ tools, callTool, emitText }) => {
      names = tools.map(({ name }) => name);
      for (const name of ["hidden", "introduced", "kept"])
        outcomes.push((await callTool(name, {})).result.isError);
      emitText("Done");
    },
    [extension],
  );
  const { main } = await f.open();
  await main.configure({ modelTools: [kept, hidden] }, context);
  expect(await (await submit(main, "Projected tools")).wait(context)).toMatchObject({
    status: "done",
  });
  expect(names).toEqual(["kept"]);
  expect(outcomes).toEqual([true, true, false]);
  expect(effects).toEqual(["kept"]);
});

test("terminating native tool ends the turn even when cancelling the external runner throws", async () => {
  const requests: ExternalTurnRequest[] = [];
  let exit;
  const extension = defineExtension({
    name: "external-await-fixture",
    tools: [
      defineTool({
        name: "await_child",
        description: "End the parent turn and wait",
        parameters: Type.Object({}),
        execute: async () => ({
          output: [{ type: "text", text: "Waiting for child" }],
          control: { terminate: true },
        }),
      }),
    ],
  });
  const f = await fixture(
    async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        exit = await request.callTool("await_child", {});
        throw new Error("transport cancelled");
      }
      request.emitText("Child result received");
    },
    [extension],
  );
  const { main } = await f.open();

  expect(await (await submit(main, "Wait")).wait(context)).toMatchObject({ status: "done" });
  expect(exit).toMatchObject({ terminate: true, result: { isError: false } });
  expect(await (await submit(main, "Child delivery")).wait(context)).toMatchObject({
    status: "done",
  });
  expect(requests[1]?.previousAnswer?.stopReason).toBe("toolUse");
  expect(requests[1]?.previousAnswer?.externalSessionId).toBeUndefined();
  expect((await main.context(context)).messages.at(-1)).toMatchObject({
    content: [{ type: "text", text: "Child result received" }],
  });
});

test("a queued steer reaches the successor turn at the native tool boundary", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const seen: string[] = [];
  let ended = false;
  const extension = defineExtension({
    name: "external-steer-fixture",
    tools: [
      defineTool({
        name: "wait_for_steer",
        description: "Test a native tool boundary",
        parameters: Type.Object({}),
        execute: async (_args, _api, ctx) => {
          started.resolve();
          await Promise.race([finish.promise, stopWhenAborted(ctx.abortSignal!)]);
          return { output: [] };
        },
      }),
    ],
  });
  const f = await fixture(
    async ({ messages, callTool, emitText }) => {
      const input = JSON.stringify(
        messages.findLast((message) => message.role === "user")?.content,
      );
      seen.push(input);
      if (input.includes("First")) {
        ended = (await callTool("wait_for_steer", {})).terminate;
        throw new Error("cancelled for steer");
      }
      emitText("Steered answer");
    },
    [extension],
  );
  const { main } = await f.open();
  const first = await submit(main, "First");
  await started.promise;
  const steer = await main.submit({ type: "input", content: "Steer", whenBusy: "steer" }, context);
  finish.resolve();
  const answered = await first.wait(context);
  expect(answered).toMatchObject({ status: "done" });
  expect(await steer.wait(context)).toMatchObject({ status: "done", answer: answered.answer });
  expect(seen).toEqual(['"First"', '"Steer"']);
  expect(ended).toBe(true);
});

test("external main awaits through Batty and receives exactly one native subagent delivery", async () => {
  const finishChild = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  let received = 0;
  let joined = false;
  const f = await fixture(
    async ({ messages, callTool, emitText, signal }) => {
      const input = JSON.stringify(
        messages.findLast((message) => message.role === "user")?.content,
      );
      if (input.includes("Child task")) {
        await Promise.race([finishChild.promise, stopWhenAborted(signal)]);
        emitText("Unique child answer");
        return;
      }
      if (input.includes("Unique child answer")) {
        received++;
        emitText("Acknowledged child");
        delivered.resolve();
        return;
      }
      const started = (await callTool("subagent", { action: "run", prompt: "Child task" })).result;
      const sessionId = JSON.stringify(started.content).match(/Session ID: (\d+)/)?.[1];
      if (!sessionId) throw new Error(JSON.stringify(started));
      joined = (await callTool("subagent", { action: "await", sessionId })).terminate;
      if (!joined) throw new Error("Native await did not terminate");
    },
    [],
    true,
  );
  const { main } = await f.open();
  try {
    expect(await (await submit(main, "Start and await")).wait(context)).toMatchObject({
      status: "done",
    });
    expect(joined).toBe(true);
    finishChild.resolve();
    await delivered.promise;
    await main.waitForIdle(context);
    expect(received).toBe(1);
    expect((await main.context(context)).messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Acknowledged child" }],
    });
    expect(f.errors).toEqual([]);
  } finally {
    finishChild.resolve();
  }
});

test("recovering an interrupted external turn does not replay or reuse its previous successful session", async () => {
  let invocations = 0;
  let previous: ExternalTurnRequest["previousAnswer"];
  const entered = Promise.withResolvers<void>();
  const f = await fixture(async (request) => {
    invocations++;
    if (invocations === 1) {
      request.emitText("Saved answer");
      return { sessionId: "old-vendor-session" };
    }
    if (invocations === 2) {
      entered.resolve();
      await stopWhenAborted(request.signal);
    }
    previous = request.previousAnswer;
    request.emitText("New answer");
  });
  let state = await f.open();
  expect(await (await submit(state.main, "First")).wait(context)).toMatchObject({ status: "done" });
  const interrupted = await submit(state.main, "Interrupted");
  await entered.promise;
  await state.close();
  state = await f.open();
  const recovered = await state.harness.submission(interrupted.id, context);
  expect(await recovered!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "interrupted",
  });
  expect((await state.harness.snapshot(LiveDoc, state.main.id, context))?.runFailure).toMatchObject(
    {
      reason: "interrupted",
    },
  );
  expect(invocations).toBe(2);

  expect(await (await submit(state.main, "New")).wait(context)).toMatchObject({ status: "done" });
  expect(invocations).toBe(3);
  expect(previous).toMatchObject({ stopReason: "aborted" });
  expect(previous?.externalSessionId).toBeUndefined();
});

test("reopening discards external tool children before replaying their gates", async () => {
  const entered = Promise.withResolvers<void>();
  let gates = 0;
  let ran = 0;
  let requests = 0;
  const extension = defineExtension({
    name: "external-abandoned-tool",
    tools: [
      defineTool({
        name: "never_run",
        description: "Do not repeat the gate",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async () => {
          ran++;
          return { output: [] };
        },
      }),
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (_call, _api, ctx) => {
          gates++;
          entered.resolve();
          await stopWhenAborted(ctx.abortSignal!);
        },
      }),
    ],
  });
  const f = await fixture(
    async ({ callTool }) => {
      requests++;
      await callTool("never_run", {});
    },
    [extension],
  );
  let state = await f.open();
  const turn = await submit(state.main, "Start a gated call");
  await entered.promise;
  await state.close();
  state = await f.open();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "interrupted",
  });
  expect({ gates, ran, requests }).toEqual({ gates: 1, ran: 0, requests: 1 });
  expect((await state.main.context(context)).messages.at(-1)).toMatchObject({
    role: "toolResult",
    toolName: "never_run",
    isError: true,
  });
});

test("native stop aborts the external runner and its in-flight ToolTask", async () => {
  const entered = Promise.withResolvers<void>();
  let aborted = false;
  let turnAborted = false;
  const extension = defineExtension({
    name: "external-stop-fixture",
    tools: [
      defineTool({
        name: "wait",
        description: "Suspend until cancelled",
        parameters: Type.Object({}),
        execute: async (_args, _api, ctx) => {
          entered.resolve();
          try {
            await stopWhenAborted(ctx.abortSignal!);
          } finally {
            aborted = ctx.abortSignal!.aborted;
          }
          return { output: [] };
        },
      }),
    ],
  });
  const f = await fixture(
    async ({ callTool, signal }) => {
      try {
        await callTool("wait", {});
      } finally {
        turnAborted = signal.aborted;
      }
    },
    [extension],
  );
  const { main } = await f.open();
  const turn = await submit(main, "Start a tool");
  await entered.promise;
  await main.abort(context);
  expect(await turn.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
  expect(aborted).toBe(true);
  await expect.poll(() => turnAborted).toBe(true);
});
