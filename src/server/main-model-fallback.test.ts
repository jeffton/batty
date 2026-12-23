import { afterEach, expect, test, vi } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  LiveDoc,
  type ExternalTurnRunner,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ANTIGRAVITY } from "./antigravity-effort";
import {
  createMainModelFallback,
  resolveConfiguredMainFallback,
  type MainFallbackPreference,
} from "./main-model-fallback";
import { getMemoryModel } from "./memory-model";
import { withModelStreamTimeout } from "./model-stream-timeout";
import { recoverNetwork } from "./network-recovery";
import { doneStream } from "./model-stream-retry-test-fixture";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

function errorStream(message: AssistantMessage): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({
      type: "error",
      reason: message.stopReason === "aborted" ? "aborted" : "error",
      error: message,
    });
    stream.end(message);
  });
  return stream;
}

function failed(
  model: Model<never>,
  errorMessage: string,
  extra: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    ...fauxAssistantMessage([], { stopReason: "error", errorMessage }),
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...extra,
  };
}

function answered(
  model: Model<never>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    ...fauxAssistantMessage(content, { stopReason }),
    api: model.api,
    provider: model.provider,
    model: model.id,
  };
}

type StreamHandler = (
  model: Model<never>,
  request: Parameters<ReturnType<typeof createModels>["streamSimple"]>[1],
  options: SimpleStreamOptions | undefined,
) => AssistantMessageEventStream;

async function createSqliteHarness(options: {
  fallback?: () => string | MainFallbackPreference | undefined;
  stream: StreamHandler;
  tools?: ReturnType<typeof defineTool>[];
  timeoutMs?: number;
  stallMaxAttempts?: number;
  maxRetries?: number;
  externalTurn?: ExternalTurnRunner;
  antigravityModels?: { id: string; thinkingLevels: string[] }[];
}) {
  const dir = await mkdtemp(path.join(tmpdir(), "batty-main-fallback-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  cleanups.push(() => rm(dir, { recursive: true, force: true }));

  const open = async (overrideStream?: StreamHandler) => {
    const models = createModels();
    models.setProvider(
      fauxProvider({
        provider: "faux-primary",
        models: [{ id: "primary", reasoning: true }],
      }).provider,
    );
    models.setProvider(
      fauxProvider({
        provider: "faux-backup",
        models: [{ id: "backup", reasoning: true }],
      }).provider,
    );
    const wrapped = recoverNetwork(withModelStreamTimeout(overrideStream ?? options.stream), {
      online: async () => true,
    });
    models.streamSimple = (model, request, streamOptions) =>
      wrapped(model, request, {
        ...streamOptions,
        timeoutMs: options.timeoutMs ?? 5_000,
      });

    const registry = createRegistry();
    let mainId!: Awaited<ReturnType<Harness["root"]>>["id"];
    registry.install(
      createMainModelFallback(
        () => mainId,
        () => {
          const selected = (options.fallback ?? (() => "faux-backup/backup"))();
          return typeof selected === "string" ? { model: selected } : selected;
        },
        (_models, preference, primaryEffort) =>
          resolveConfiguredMainFallback(
            preference,
            primaryEffort,
            (candidate) => getMemoryModel(models, candidate),
            {
              enabled: () => true,
              find: async (candidate) =>
                options.antigravityModels?.find((item) => item.id === candidate),
            },
          ),
      ),
    );
    if (options.tools?.length) {
      registry.install(defineExtension({ name: "test-tools", tools: options.tools }));
    }

    const db = await openNodeSqliteDatabase(dbPath);
    const storage = await SqliteStorage.open(db);
    const harnessOptions: HarnessOptions = {
      models,
      registry,
      ...(options.externalTurn ? { externalTurn: options.externalTurn } : {}),
      settings: {
        extensions: registry.snapshot().installed(),
        retry: {
          enabled: (options.maxRetries ?? 0) > 0,
          maxRetries: options.maxRetries ?? 0,
          baseDelayMs: 5,
          maxAgentDelayMs: 10,
        },
        stream: {
          timeoutMs: options.timeoutMs ?? 5_000,
          stallMaxAttempts: options.stallMaxAttempts ?? 2,
          stallRetryDelayMs: 0,
        },
      },
    };
    const harness = await Harness.open(storage, harnessOptions, context);
    const main = await harness.root(context, {
      agent: {
        model: { provider: "faux-primary", modelId: "primary" },
        thinkingLevel: "medium",
      },
    });
    mainId = main.id;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await harness.close(context);
    };
    cleanups.push(close);
    return { harness, main, models, close };
  };

  return { open };
}

test.each([
  ["Request blocked", "Codex error: Request blocked", undefined],
  ["Invalid prompt / flagged", "Invalid prompt: flagged", undefined],
  ["provider refusal", "Refused by policy", "refusal"],
  ["HTTP 400 error", "400 Bad Request", undefined],
  ["unknown error", "Something unexpected happened", undefined],
])(
  "main falls back on %s, preserves primary model preference, and returns to primary next turn",
  async (_label, errorMessage, rawStopReason) => {
    const calls: string[] = [];
    const { open } = await createSqliteHarness({
      stream: (model) => {
        calls.push(`${model.provider}/${model.id}`);
        if (model.provider === "faux-primary" && calls.length === 1) {
          return errorStream(failed(model, errorMessage, rawStopReason ? { rawStopReason } : {}));
        }
        return doneStream(answered(model, [fauxText(`reply from ${model.id}`)]));
      },
    });
    const { main } = await open();

    const first = await (
      await main.submit({ type: "input", content: "first" }, context)
    ).wait(context);
    expect(first.status).toBe("done");
    expect(calls).toEqual(["faux-primary/primary", "faux-backup/backup"]);
    expect((await main.agent(context)).model).toEqual({
      provider: "faux-primary",
      modelId: "primary",
    });

    const entries = (await main.entries({}, 50, undefined, context)).items.toReversed();
    const fallbackNotice = entries.find((entry) => entry.kind === "pi.model-fallback");
    expect(fallbackNotice?.data).toMatchObject({
      from: "faux-primary/primary",
      to: "faux-backup/backup",
      error: errorMessage,
      text: expect.stringContaining("Switching to fallback model faux-backup/backup"),
    });
    const finalEntry = entries.findLast((entry) => entry.kind === "pi.assistant");
    expect(finalEntry?.model?.[0]).toMatchObject({
      provider: "faux-backup",
      model: "backup",
      stopReason: "stop",
    });

    const second = await (
      await main.submit({ type: "input", content: "second" }, context)
    ).wait(context);
    expect(second.status).toBe("done");
    expect(calls).toEqual(["faux-primary/primary", "faux-backup/backup", "faux-primary/primary"]);
  },
);

test("main exhausts existing retry policy on retryable 503 before switching once to fallback", async () => {
  const calls: string[] = [];
  const { open } = await createSqliteHarness({
    maxRetries: 2,
    stream: (model) => {
      calls.push(`${model.provider}/${model.id}`);
      if (model.provider === "faux-primary") {
        return errorStream(failed(model, "503 Service temporarily unavailable"));
      }
      return doneStream(answered(model, [fauxText("backup succeeded")]));
    },
  });
  const { main } = await open();
  const result = await (await main.submit({ type: "input", content: "hi" }, context)).wait(context);
  expect(result.status).toBe("done");
  // 1 initial attempt + 2 retries = 3 primary attempts, then 1 fallback attempt.
  expect(calls).toEqual([
    "faux-primary/primary",
    "faux-primary/primary",
    "faux-primary/primary",
    "faux-backup/backup",
  ]);
});

test("main exhausts stall watchdog retries before switching to fallback", async () => {
  const calls: string[] = [];
  const { open } = await createSqliteHarness({
    timeoutMs: 40,
    stallMaxAttempts: 2,
    stream: (model) => {
      calls.push(`${model.provider}/${model.id}`);
      if (model.provider === "faux-primary") return new AssistantMessageEventStream();
      return doneStream(answered(model, [fauxText("backup after stall")]));
    },
  });
  const { main } = await open();
  const result = await (
    await main.submit({ type: "input", content: "stall" }, context)
  ).wait(context);
  expect(result.status).toBe("done");
  expect(calls).toEqual(["faux-primary/primary", "faux-primary/primary", "faux-backup/backup"]);
});

test("both primary and fallback failing stops after one fallback attempt and preserves both errors", async () => {
  const calls: string[] = [];
  const { open } = await createSqliteHarness({
    stream: (model) => {
      calls.push(`${model.provider}/${model.id}`);
      if (model.provider === "faux-primary") {
        return errorStream(failed(model, "Primary error: Request blocked"));
      }
      return errorStream(failed(model, "Backup error: 500 internal"));
    },
  });
  const { harness, main } = await open();
  const result = await (
    await main.submit({ type: "input", content: "fail both" }, context)
  ).wait(context);
  expect(result.status).toBe("unanswered");
  expect(calls).toEqual(["faux-primary/primary", "faux-backup/backup"]);

  const live = await harness.snapshot(LiveDoc, main.id, context);
  expect(live?.runFailure?.detail).toContain("Primary error: Request blocked");
  expect(live?.runFailure?.detail).toContain("Backup error: 500 internal");
  const entries = (await main.entries({}, 50, undefined, context)).items.toReversed();
  expect(entries.filter((entry) => entry.kind === "pi.model-fallback")).toHaveLength(1);
});

test("explicit Stop and provider abort never trigger main fallback", async () => {
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const { open } = await createSqliteHarness({
    stream: (model, _request, options) => {
      calls.push(`${model.provider}/${model.id}`);
      if (calls.length === 1) {
        started.resolve();
        const stream = new AssistantMessageEventStream();
        options?.signal?.addEventListener(
          "abort",
          () => {
            const aborted = failed(model, "Aborted", { stopReason: "aborted" });
            stream.push({ type: "error", reason: "aborted", error: aborted });
            stream.end(aborted);
          },
          { once: true },
        );
        return stream;
      }
      return errorStream(failed(model, "Aborted", { stopReason: "aborted" }));
    },
  });
  const { main } = await open();

  const stopped = await main.submit({ type: "input", content: "stop me" }, context);
  await started.promise;
  await main.abort(context);
  expect((await stopped.wait(context)).status).toBe("unanswered");
  expect(calls).toEqual(["faux-primary/primary"]);

  const aborted = await main.submit({ type: "input", content: "provider abort" }, context);
  expect((await aborted.wait(context)).status).toBe("unanswered");
  expect(calls).toEqual(["faux-primary/primary", "faux-primary/primary"]);
});

test("partial main tool round does not replay completed tools across fallback and SQLite restart", async () => {
  let toolExecutions = 0;
  let configuredFallback: string | undefined = "faux-backup/backup";
  const backupStarted = Promise.withResolvers<void>();
  const calls: string[] = [];

  const sideEffectTool = defineTool({
    name: "record_effect",
    description: "Run one durable side effect",
    parameters: Type.Object({ value: Type.String() }),
    execute: async ({ value }) => {
      toolExecutions++;
      return { output: [{ type: "text", text: `effect:${value}:${toolExecutions}` }] };
    },
  });

  const { open } = await createSqliteHarness({
    fallback: () => configuredFallback,
    tools: [sideEffectTool],
    maxRetries: 1,
    stream: (model, request) => {
      calls.push(`${model.provider}/${model.id}`);
      if (model.provider === "faux-primary") {
        const hasToolResult = request.messages.some((message) => message.role === "toolResult");
        if (!hasToolResult) {
          return doneStream(
            answered(
              model,
              [fauxToolCall("record_effect", { value: "once" }, { id: "call-1" })],
              "toolUse",
            ),
          );
        }
        return errorStream(failed(model, "Primary failed after tool"));
      }
      backupStarted.resolve();
      // Hang until simulated host restart interrupts the in-flight fallback request.
      return new AssistantMessageEventStream();
    },
  });

  const firstRun = await open();
  const submission = await firstRun.main.submit({ type: "input", content: "do work" }, context);
  await backupStarted.promise;
  // Simulate host restart while the first fallback request is in flight, and change the setting.
  await firstRun.close();
  configuredFallback = undefined;

  const resumedCalls: string[] = [];
  const secondRun = await open((model, request) => {
    resumedCalls.push(`${model.provider}/${model.id}`);
    const hasToolResult = request.messages.some((message) => message.role === "toolResult");
    expect(hasToolResult).toBe(true);
    return doneStream(answered(model, [fauxText("completed after restart")]));
  });
  secondRun.harness.resume();

  const settled = await (await secondRun.harness.submission(submission.id, context))!.wait(context);
  expect(settled.status).toBe("done");
  expect(toolExecutions).toBe(1);
  expect(calls).toEqual(["faux-primary/primary", "faux-primary/primary", "faux-backup/backup"]);
  // Pinned fallback survives restart even after the setting was cleared.
  expect(resumedCalls).toEqual(["faux-backup/backup"]);

  const entries = (await secondRun.main.entries({}, 50, undefined, context)).items.toReversed();
  expect(entries.filter((entry) => entry.kind === "pi.model-fallback")).toHaveLength(1);
  const finals = entries.filter(
    (entry) =>
      entry.kind === "pi.assistant" &&
      entry.model?.[0]?.role === "assistant" &&
      entry.model[0].stopReason === "stop",
  );
  expect(finals).toHaveLength(1);
  expect(finals[0]?.model?.[0]).toMatchObject({ provider: "faux-backup", model: "backup" });
});

test("main does not switch when fallback is unset or identical to primary", async () => {
  const calls: string[] = [];
  const { open } = await createSqliteHarness({
    fallback: () => "faux-primary/primary",
    stream: (model) => {
      calls.push(`${model.provider}/${model.id}`);
      return errorStream(failed(model, "Primary failed"));
    },
  });
  const { main } = await open();
  const result = await (
    await main.submit({ type: "input", content: "same model" }, context)
  ).wait(context);
  expect(result.status).toBe("unanswered");
  expect(calls).toEqual(["faux-primary/primary"]);
});

test("workers never use main fallback", async () => {
  const calls: string[] = [];
  const { open } = await createSqliteHarness({
    stream: (model) => {
      calls.push(`${model.provider}/${model.id}`);
      return errorStream(failed(model, "Worker primary failed"));
    },
  });
  const { harness } = await open();
  const worker = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "faux-primary", modelId: "primary" },
        thinkingLevel: "medium",
      },
    },
    context,
  );
  const result = await (
    await worker.submit({ type: "input", content: "worker task" }, context)
  ).wait(context);
  expect(result.status).toBe("unanswered");
  expect(calls).toEqual(["faux-primary/primary"]);
});

test("main supports fallback between external (Antigravity) and native models in both directions", async () => {
  const nativeCalls: string[] = [];
  const externalCalls: string[] = [];
  let failExternal = true;
  let configuredFallback: string | undefined = "faux-backup/backup";

  const externalTurn: ExternalTurnRunner = {
    matches: ({ provider }) => provider === ANTIGRAVITY,
    async run(turn) {
      externalCalls.push(`${turn.model.provider}/${turn.model.modelId}`);
      if (failExternal) throw new Error("Antigravity quota exceeded");
      await turn.applyEvent({ seq: 1, type: "text", kind: "message", delta: "from antigravity" });
      return { stopReason: "stop" };
    },
  };

  const { open } = await createSqliteHarness({
    fallback: () => configuredFallback,
    externalTurn,
    antigravityModels: [{ id: "antigravity/gemini-4-neon", thinkingLevels: ["medium", "high"] }],
    stream: (model) => {
      nativeCalls.push(`${model.provider}/${model.id}`);
      if (model.provider === "faux-primary") {
        return errorStream(failed(model, "Primary native failed"));
      }
      return doneStream(answered(model, [fauxText("from native backup")]));
    },
  });

  const { main } = await open();
  // Direction 1: Antigravity primary -> native fallback.
  await main.configure(
    {
      model: { provider: ANTIGRAVITY, modelId: "gemini-4-neon" },
      thinkingLevel: "agy:high" as never,
    },
    context,
  );
  const first = await (
    await main.submit({ type: "input", content: "ext to native" }, context)
  ).wait(context);
  expect(first.status).toBe("done");
  expect(externalCalls).toEqual(["antigravity/gemini-4-neon"]);
  expect(nativeCalls).toEqual(["faux-backup/backup"]);

  // Direction 2: Native primary -> Antigravity fallback.
  failExternal = false;
  configuredFallback = "antigravity/gemini-4-neon";
  await main.configure(
    { model: { provider: "faux-primary", modelId: "primary" }, thinkingLevel: "high" },
    context,
  );
  const second = await (
    await main.submit({ type: "input", content: "native to ext" }, context)
  ).wait(context);
  expect(second.status).toBe("done");
  expect(nativeCalls).toEqual(["faux-backup/backup", "faux-primary/primary"]);
  expect(externalCalls).toEqual(["antigravity/gemini-4-neon", "antigravity/gemini-4-neon"]);
});

test("main fallback uses explicit configured effort for native and Antigravity models instead of inheriting primary effort", async () => {
  const nativeCalls: { model: string; reasoning: string | undefined }[] = [];
  const externalCalls: { model: string; thinkingLevel: string }[] = [];
  let failExternal = false;
  let configuredFallback: MainFallbackPreference | undefined = {
    model: "faux-backup/backup",
    thinkingLevel: "low",
  };

  const externalTurn: ExternalTurnRunner = {
    matches: ({ provider }) => provider === ANTIGRAVITY,
    async run(turn) {
      externalCalls.push({
        model: `${turn.model.provider}/${turn.model.modelId}`,
        thinkingLevel: turn.thinkingLevel,
      });
      if (failExternal) throw new Error("Antigravity quota exceeded");
      await turn.applyEvent({ seq: 1, type: "text", kind: "message", delta: "from antigravity" });
      return { stopReason: "stop" };
    },
  };

  const { open } = await createSqliteHarness({
    fallback: () => configuredFallback,
    externalTurn,
    antigravityModels: [
      { id: "antigravity/gemini-4-neon", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "antigravity/with-off", thinkingLevels: ["off", "low", "high"] },
    ],
    stream: (model, _request, streamOptions) => {
      nativeCalls.push({
        model: `${model.provider}/${model.id}`,
        reasoning: streamOptions?.reasoning,
      });
      if (model.provider === "faux-primary") {
        return errorStream(failed(model, "Primary native failed"));
      }
      return doneStream(answered(model, [fauxText("from native backup")]));
    },
  });

  const { main } = await open();

  // 1. Native primary (high) -> native fallback with explicit low effort.
  await main.configure(
    { model: { provider: "faux-primary", modelId: "primary" }, thinkingLevel: "high" },
    context,
  );
  expect(
    (
      await (
        await main.submit({ type: "input", content: "native->native low" }, context)
      ).wait(context)
    ).status,
  ).toBe("done");
  expect(nativeCalls.at(-1)).toEqual({ model: "faux-backup/backup", reasoning: "low" });

  // 2. Native primary (high) -> native fallback with explicit off effort.
  configuredFallback = { model: "faux-backup/backup", thinkingLevel: "off" };
  expect(
    (
      await (
        await main.submit({ type: "input", content: "native->native off" }, context)
      ).wait(context)
    ).status,
  ).toBe("done");
  expect(nativeCalls.at(-1)).toEqual({ model: "faux-backup/backup", reasoning: undefined });

  // 3. Native primary (low) -> Antigravity fallback with explicit xhigh effort.
  configuredFallback = { model: "antigravity/gemini-4-neon", thinkingLevel: "xhigh" };
  await main.configure(
    { model: { provider: "faux-primary", modelId: "primary" }, thinkingLevel: "low" },
    context,
  );
  expect(
    (
      await (
        await main.submit({ type: "input", content: "native->agy xhigh" }, context)
      ).wait(context)
    ).status,
  ).toBe("done");
  expect(externalCalls.at(-1)).toEqual({
    model: "antigravity/gemini-4-neon",
    thinkingLevel: "agy:xhigh",
  });

  // 4. Native primary (high) -> Antigravity fallback with explicit off effort (advertised by model).
  configuredFallback = { model: "antigravity/with-off", thinkingLevel: "off" };
  await main.configure(
    { model: { provider: "faux-primary", modelId: "primary" }, thinkingLevel: "high" },
    context,
  );
  expect(
    (
      await (
        await main.submit({ type: "input", content: "native->agy off" }, context)
      ).wait(context)
    ).status,
  ).toBe("done");
  expect(externalCalls.at(-1)).toEqual({
    model: "antigravity/with-off",
    thinkingLevel: "agy:off",
  });

  // 5. Antigravity primary (high) -> native fallback with explicit low effort.
  failExternal = true;
  configuredFallback = { model: "faux-backup/backup", thinkingLevel: "low" };
  await main.configure(
    {
      model: { provider: ANTIGRAVITY, modelId: "gemini-4-neon" },
      thinkingLevel: "agy:high" as never,
    },
    context,
  );
  expect(
    (
      await (
        await main.submit({ type: "input", content: "agy->native low" }, context)
      ).wait(context)
    ).status,
  ).toBe("done");
  expect(nativeCalls.at(-1)).toEqual({ model: "faux-backup/backup", reasoning: "low" });
});
