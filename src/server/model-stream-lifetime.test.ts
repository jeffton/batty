import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { storageRoot } from "./test-storage";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { Harness } from "@earendil-works/pi-durable";
import * as presentation from "./message-presentation";
import { loadConfig } from "./config";
import {
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_STREAM_STALL_MAX_ATTEMPTS,
} from "./model-stream-timeout";
import { writeStoredOptions } from "./options";
import { Runtime, context } from "./runtime";

const realDeadline = process.env.BATTY_TEST_REAL_MODEL_DEADLINE === "1";
const shortDeadlineMs = 600;
const deadlineMs = realDeadline ? MODEL_STREAM_IDLE_TIMEOUT_MS : shortDeadlineMs;
const timeoutOverrideMs = realDeadline ? undefined : shortDeadlineMs;
const bashSeconds = realDeadline ? deadlineMs / 1000 + 1 : 1.5;
const mainModel = "stream-lifetime-fixture";

afterEach(() => vi.useRealTimers());

const tool = (name: string, args: Record<string, JsonValue>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

async function withRuntime(
  check: (runtime: Runtime, provider: ReturnType<typeof fauxProvider>) => Promise<void>,
  timeoutMs?: number,
) {
  const directory = await mkdtemp(join(storageRoot, "batty-model-lifetime-"));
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
    const provider = fauxProvider({
      api: "openai-codex-responses",
      provider: "openai-codex",
      models: [{ id: mainModel }],
    });
    if (timeoutMs !== undefined) {
      const open = Harness.open;
      vi.spyOn(Harness, "open").mockImplementationOnce((storage, options, ctx) => {
        const settings =
          typeof options.settings === "function" ? options.settings() : options.settings;
        expect(settings?.stream?.timeoutMs).toBe(MODEL_STREAM_IDLE_TIMEOUT_MS);
        expect(settings?.stream?.stallMaxAttempts).toBe(MODEL_STREAM_STALL_MAX_ATTEMPTS);
        return open(
          storage,
          {
            ...options,
            settings: {
              ...settings,
              stream: { ...settings?.stream, timeoutMs, stallRetryDelayMs: 0 },
            },
          },
          ctx,
        );
      });
    }
    runtime = await Runtime.open(
      {
        ...(await loadConfig(directory)),
        selfPath: work,
        defaultProvider: "openai-codex",
        defaultModel: mainModel,
        defaultThinkingLevel: "off",
      },
      {
        resume: false,
        beforeStart: ({ models }) => models.registerNativeProvider(provider.provider),
      },
    );
    await check(runtime, provider);
  } finally {
    try {
      if (runtime) {
        try {
          await runtime.tools.stopMain(runtime.main, context);
        } finally {
          await runtime.close();
        }
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  }
}

async function submit(runtime: Runtime, content: string, timeoutMs: number) {
  const ctx = withAbortSignal(AbortSignal.timeout(timeoutMs), context);
  const input = await runtime.main.submit({ type: "input", content }, ctx);
  expect((await input.wait(ctx)).status).toBe("done");
}

test.each(["provider", "finalization"] as const)(
  "a stalled %s releases main's FIFO, records one visible failure and fences late subagent.run",
  async (phase) => {
    await withRuntime(async (runtime, provider) => {
      const stallAttempts = phase === "provider" ? MODEL_STREAM_STALL_MAX_ATTEMPTS : 1;
      const entered = Array.from({ length: stallAttempts }, () => Promise.withResolvers<void>());
      const release = Promise.withResolvers<void>();
      const followup = Promise.withResolvers<void>();
      const conclude = Promise.withResolvers<void>();
      const call = tool("subagent", { action: "run", prompt: "must not be dispatched" });
      const stall = async (attempt: number) => {
        entered[attempt]!.resolve();
        await release.promise;
      };
      if (phase === "finalization")
        vi.spyOn(presentation, "applyMessageAttachments").mockImplementationOnce(() => stall(0));
      provider.setResponses([
        ...entered.map((_, attempt) => async () => {
          if (phase === "provider") await stall(attempt);
          return call;
        }),
        async (request) => {
          const inputs = request.messages.filter((m) => m.role === "user").map((m) => m.content);
          expect(inputs.slice(-2)).toEqual(["follow-up one", "follow-up two"]);
          followup.resolve();
          await conclude.promise;
          return fauxAssistantMessage("queue drained");
        },
      ]);
      const phaseDeadline = AbortSignal.timeout(shortDeadlineMs + 5000);
      const phaseContext = withAbortSignal(phaseDeadline, context);
      const waitForAbort = once(phaseDeadline, "abort").then(() => {
        throw phaseDeadline.reason;
      });
      const waitForPhase = <T>(promise: Promise<T>) => Promise.race([promise, waitForAbort]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = await waitForPhase(
          runtime.main.submit({ type: "input", content: "start worker" }, phaseContext),
        );
        await waitForPhase(entered[0]!.promise);
        const queued = [];
        for (const number of ["one", "two"]) {
          queued.push(
            await waitForPhase(
              runtime.main.submit(
                { type: "input", whenBusy: "followUp", content: `follow-up ${number}` },
                phaseContext,
              ),
            ),
          );
        }
        for (const attempt of entered) {
          await waitForPhase(attempt.promise);
          await vi.advanceTimersByTimeAsync(shortDeadlineMs);
        }
        expect(await first.wait(phaseContext)).toMatchObject({
          status: "unanswered",
          reason: "model_error",
          detail: expect.stringContaining("Model stream stalled"),
        });
        await waitForPhase(followup.promise);
        const state = await runtime.state();
        const errors = state.messages.filter(
          (m) => m.role === "assistant" && m.stopReason === "error",
        );
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
          errorMessage: expect.stringContaining(`no ${phase} progress for ${shortDeadlineMs} ms`),
        });
        release.resolve();
        conclude.resolve();
        for (const submission of queued)
          expect((await submission.wait(phaseContext)).status).toBe("done");
        await runtime.main.waitForIdle(phaseContext);
        const final = await runtime.state();
        expect(final.messages.at(-1)).toMatchObject({
          role: "assistant",
          blocks: [expect.objectContaining({ text: "queue drained" })],
        });
        expect(final.messages.some((m) => m.role === "toolResult")).toBe(false);
        expect(final.pendingMessageCount).toBe(0);
        expect(final.isStreaming).toBe(false);
        expect(await runtime.orchestration.listRunning()).toHaveLength(0);
        expect(provider.state.callCount).toBe(stallAttempts + 1);
      } finally {
        vi.useRealTimers();
        release.resolve();
        conclude.resolve();
      }
    }, shortDeadlineMs);
  },
  30_000,
);

test("stalled membership resolution cannot admit a late tool checkpoint", async () => {
  await withRuntime(async (runtime, provider) => {
    type Transaction = { stagedTasks(): { state: { checkpoint?: { phase: string } } }[] };
    const harness = runtime.harness as unknown as {
      membershipKeys(tx: Transaction): string[] | Promise<string[]>;
    };
    const membership = harness.membershipKeys.bind(harness);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stream = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    vi.spyOn(harness, "membershipKeys").mockImplementation(async (tx) => {
      if (tx.stagedTasks().some((task) => task.state.checkpoint?.phase === "tools")) {
        entered.resolve();
        await release.promise;
      }
      return membership(tx);
    });
    provider.setResponses([
      async () => {
        ready.resolve();
        await stream.promise;
        return tool("subagent", { action: "run", prompt: "never admit" });
      },
      () => fauxAssistantMessage("queue drained"),
    ]);
    try {
      const first = await runtime.main.submit({ type: "input", content: "start worker" }, context);
      await ready.promise;
      const next = await runtime.main.submit(
        { type: "input", content: "follow-up", whenBusy: "followUp" },
        context,
      );
      stream.resolve();
      await entered.promise;
      await delay(shortDeadlineMs * 2);
      release.resolve();
      expect(await first.wait(context)).toMatchObject({
        status: "unanswered",
        reason: "model_error",
        detail: expect.stringContaining("no finalization progress"),
      });
      expect((await next.wait(context)).status).toBe("done");
      await runtime.main.waitForIdle(context);
      const state = await runtime.state();
      expect(
        state.messages.filter((m) => m.role === "assistant" && m.stopReason === "error"),
      ).toHaveLength(1);
      expect(state.messages.some((m) => m.role === "toolResult")).toBe(false);
      expect(await runtime.orchestration.listRunning()).toHaveLength(0);
      expect(provider.state.callCount).toBe(2);
    } finally {
      stream.resolve();
      release.resolve();
    }
  }, shortDeadlineMs);
}, 15_000);

test.skipIf(process.platform === "win32")(
  "the main Codex watchdog releases a completed model stream while real Bash runs",
  async () => {
    await withRuntime(async (runtime, provider) => {
      let signal: AbortSignal | undefined;
      let startedAt = 0;
      expect(bashSeconds * 1000).toBeGreaterThan(deadlineMs);
      provider.setResponses([
        (_request, options) => {
          expect(options?.timeoutMs).toBeUndefined();
          signal = options?.signal;
          startedAt = performance.now();
          return tool("bash", { command: `sleep ${bashSeconds} && printf shell-finished` });
        },
        (request) => {
          expect(performance.now() - startedAt).toBeGreaterThanOrEqual(bashSeconds * 1000);
          expect(signal?.aborted).toBe(false);
          expect(request.messages.at(-1)).toMatchObject({
            role: "toolResult",
            toolName: "bash",
            isError: false,
            content: [expect.objectContaining({ text: "shell-finished" })],
          });
          return fauxAssistantMessage("main continued after Bash");
        },
      ]);

      await submit(runtime, "run the Bash fixture", bashSeconds * 1000 + 5000);
      expect((await runtime.state()).runFailure).toBeNull();
      expect((await runtime.main.context(context)).messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [expect.objectContaining({ text: "main continued after Bash" })],
      });
    }, timeoutOverrideMs);
  },
  realDeadline ? deadlineMs + 20_000 : 15_000,
);

test(
  "the main Codex watchdog leaves a durable remote subagent await in flight",
  async () => {
    await withRuntime(async (runtime, provider) => {
      const sessionId = "remote:fixture:42";
      const result = "remote fixture completed";
      const remote = new EventEmitter();
      const waitForAssignment = vi.fn(async (_target, signal: AbortSignal) => {
        await once(remote, "done", { signal });
        return { status: "completed", text: result };
      });
      runtime.orchestration.setRemoteWorkers({
        list: () => [],
        workspaces: async () => [],
        models: async () => ({ models: [] }),
        command: async () => {
          throw new Error("Unscripted fixture command");
        },
        join: async () => {
          throw new Error("Unscripted fixture join");
        },
        awaitTarget: async () => ({ sessionId, node: "fixture", assignmentId: "420", owned: true }),
        waitForAssignment,
      });
      let signal: AbortSignal | undefined;
      provider.setResponses([
        (_request, options) => {
          signal = options?.signal;
          return tool("subagent", { action: "await", sessionId });
        },
        (request) => {
          expect(request.messages.at(-1)).toMatchObject({
            role: "user",
            content: expect.stringContaining(result),
          });
          return fauxAssistantMessage("main continued after remote await");
        },
      ]);

      try {
        await submit(runtime, "wait for the remote fixture", 5000);
        await vi.waitFor(() => expect(waitForAssignment).toHaveBeenCalledOnce(), { timeout: 5000 });
        const waiterSignal = waitForAssignment.mock.calls[0]![1];
        await delay(deadlineMs + shortDeadlineMs);
        expect(signal?.aborted).toBe(false);
        expect(waiterSignal.aborted).toBe(false);
        expect(remote.listenerCount("done")).toBe(1);
        expect((await runtime.state()).runFailure).toBeNull();
        expect(provider.state.callCount).toBe(1);

        remote.emit("done");
        await vi.waitFor(
          async () =>
            expect((await runtime.main.context(context)).messages.at(-1)).toMatchObject({
              role: "assistant",
              content: [expect.objectContaining({ text: "main continued after remote await" })],
            }),
          { timeout: 5000 },
        );
        expect((await runtime.state()).runFailure).toBeNull();
      } finally {
        remote.emit("done");
      }
    }, timeoutOverrideMs);
  },
  realDeadline ? deadlineMs + 20_000 : 15_000,
);
