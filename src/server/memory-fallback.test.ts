import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, test, vi } from "vite-plus/test";
import { MemoryNodesDoc } from "./memory-documents";
import { cleanup, fixture } from "./memory-test-fixture";

const primary = "faux/faux-1";
const alternate = "faux-alternate/faux-2";

function failed(errorMessage: string, rawStopReason?: string) {
  return { ...fauxAssistantMessage([], { stopReason: "error", errorMessage }), rawStopReason };
}

function source(request: { messages: { content?: unknown }[] }) {
  return String(request.messages[1]?.content);
}

async function fallbackFixture() {
  const f = await fixture();
  f.models.setProvider(
    fauxProvider({
      provider: "faux-alternate",
      models: [{ id: "faux-2", reasoning: true }],
    }).provider,
  );
  const complete = vi.fn<typeof f.models.completeSimple>();
  f.models.completeSimple = complete;

  const open = async (
    overrides: { memoryReasoning?: string; memoryFallbackReasoning?: string } = {},
  ) => {
    const state = await f.open({
      compress: undefined,
      memoryModel: primary,
      memoryFallbackModel: alternate,
      memoryReasoning: "off",
      nodeBytes: 80,
      viewBytes: 10_000,
      onError: () => {},
      ...overrides,
    });
    const preparation = withCancel(context);
    let closing: Promise<void> | undefined;
    const close = () => {
      preparation.cancel();
      return (closing ??= state.memory.close().then(() => state.harness.close(context)));
    };
    cleanup.push(close);
    return {
      ...state,
      close,
      prepare: () => state.memory.prepare(preparation.context),
      append: async (...ids: number[]) =>
        state.main.commit(async (tx) => {
          for (const id of ids) {
            await tx.appendEntry(state.main.id, {
              kind: "pi.user",
              model: [
                { role: "user", content: `leaf-${id}:${"x".repeat(120)}`, timestamp: id + 1 },
              ],
            });
          }
        }, context),
      node: (key: string) => state.harness.snapshot(MemoryNodesDoc, state.main.id, key, context),
    };
  };
  const calledModels = (id: number) =>
    complete.mock.calls
      .filter(([, request]) => source(request).includes(`leaf-${id}:`))
      .map(([model]) => `${model.provider}/${model.id}`);
  return { open, complete, calledModels };
}

test("fallback is local to the failed node and its accounting survives reopening SQLite", async () => {
  const f = await fallbackFixture();
  f.complete.mockImplementation(async (model, request) => {
    if (!source(request).includes("leaf-0:")) return fauxAssistantMessage("primary summary");
    return model.id === "faux-1"
      ? failed("HTTP 503 from the primary")
      : fauxAssistantMessage("alternate summary");
  });

  const state = await f.open();
  await state.append(0, 1);
  await state.prepare();

  expect(f.calledModels(0)).toEqual([primary, alternate]);
  expect(f.calledModels(1)).toEqual([primary]);
  expect(f.complete).toHaveBeenCalledTimes(3);
  const [first, second] = f.complete.mock.calls.filter(([, request]) =>
    source(request).includes("leaf-0:"),
  );
  expect(source(second![1])).toBe(source(first![1]));
  expect((await state.node("0+1"))?.text).toBe("alternate summary");
  expect((await state.node("1+1"))?.text).toBe("primary summary");
  expect(state.memory.status()).toMatchObject({ settled: 2, error: undefined });
  expect((await state.memory.usage()).incremental.attempts).toBe(3);
  const fallback = state.memory.status().fallback;
  expect(fallback).toMatchObject({
    from: primary,
    to: alternate,
    at: expect.any(Number),
    error: expect.stringContaining("HTTP 503 from the primary"),
  });
  expect(fallback?.fallbackError).toBeUndefined();

  await state.close();
  const reopened = await f.open();
  expect(reopened.memory.status().fallback).toEqual(fallback);
  await reopened.prepare();
  expect(reopened.memory.status().fallback).toEqual(fallback);
  expect((await reopened.memory.usage()).incremental.attempts).toBe(3);
  expect(f.complete).toHaveBeenCalledTimes(3);
  const ledger = (await reopened.main.entries({}, 100, undefined, context)).items
    .toReversed()
    .filter((entry) => entry.kind === "batty.memory-call")
    .map((entry) => entry.data as { start: number; sourceHash: string })
    .filter((call) => call.start === 0);
  expect(ledger).toMatchObject([
    { count: 1, provider: "faux", model: "faux-1", stopReason: "error" },
    { count: 1, provider: "faux-alternate", model: "faux-2", stopReason: "stop" },
  ]);
  expect(ledger[0]?.sourceHash).toEqual(expect.any(String));
  expect(ledger[1]?.sourceHash).toBe(ledger[0]?.sourceHash);
});

test.each([
  ["Request blocked", () => failed("Codex error: Request blocked")],
  ["Invalid prompt / flagged", () => failed("Invalid prompt: flagged")],
  ["native refusal", () => failed("Refused by provider", "refusal")],
  ["HTTP 400 error", () => failed("400 Bad Request")],
  ["stream stall", () => failed("Native stream stalled", "model_stream_stalled")],
  ["unknown provider failure", () => failed("Unexpected provider failure")],
])("switches to configured fallback on %s", async (_label, response) => {
  const f = await fallbackFixture();
  f.complete.mockResolvedValueOnce(response());
  f.complete.mockResolvedValueOnce(fauxAssistantMessage("alternate summary"));

  const state = await f.open();
  await state.append(0);
  await state.prepare();

  expect(f.calledModels(0)).toEqual([primary, alternate]);
  expect((await state.node("0+1"))?.text).toBe("alternate summary");
  expect(state.memory.status().fallback).toMatchObject({
    from: primary,
    to: alternate,
    error: response().errorMessage,
  });
});

test("a thrown provider error triggers the configured alternate", async () => {
  const f = await fallbackFixture();
  f.complete.mockRejectedValueOnce(new Error("Socket reset"));
  f.complete.mockResolvedValueOnce(fauxAssistantMessage("alternate summary"));
  const state = await f.open();
  await state.append(0);
  await state.prepare();

  expect(f.calledModels(0)).toEqual([primary, alternate]);
  expect((await state.node("0+1"))?.text).toBe("alternate summary");
  expect(state.memory.status().fallback).toMatchObject({ error: "Socket reset" });
});

test("a failed alternate leaves its node unpublished, preserves both errors, and keeps the in-flight sibling", async () => {
  const f = await fallbackFixture();
  const siblingStarted = Promise.withResolvers<void>();
  const releaseSibling = Promise.withResolvers<void>();
  f.complete.mockImplementation(async (model, request) => {
    if (source(request).includes("leaf-1:")) {
      siblingStarted.resolve();
      await releaseSibling.promise;
      return fauxAssistantMessage("sibling summary");
    }
    if (model.id === "faux-1") return failed("Native stream stalled", "model_stream_stalled");
    await siblingStarted.promise;
    return failed("Alternate failed without a recognized cause");
  });

  const state = await f.open();
  await state.append(0, 1);
  cleanup.push(async () => {
    siblingStarted.resolve();
    releaseSibling.resolve();
  });
  const pending = state.prepare();
  await Promise.all([
    expect(pending).rejects.toThrow("Alternate failed without a recognized cause"),
    (async () => {
      try {
        await vi.waitFor(() =>
          expect(state.memory.status().fallback?.fallbackError).toContain(
            "Alternate failed without a recognized cause",
          ),
        );
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        releaseSibling.resolve();
      }
    })(),
  ]);

  expect(f.calledModels(0)).toEqual([primary, alternate]);
  expect(f.calledModels(1)).toEqual([primary]);
  expect(await state.node("0+1")).toBeUndefined();
  expect(await state.node("0+2")).toBeUndefined();
  expect((await state.node("1+1"))?.text).toBe("sibling summary");
  expect(state.memory.status()).toMatchObject({ settled: 0 });
  expect(state.memory.status().error).toContain("Native stream stalled");
  expect(state.memory.status().error).toContain("Alternate failed without a recognized cause");
  expect((await state.memory.usage()).incremental.attempts).toBe(3);
  const fallback = state.memory.status().fallback;
  expect(fallback).toMatchObject({
    from: primary,
    to: alternate,
    at: expect.any(Number),
    error: expect.stringContaining("Native stream stalled"),
    fallbackError: expect.stringContaining("Alternate failed without a recognized cause"),
  });

  await state.close();
  const reopened = await f.open();
  expect(reopened.memory.status().fallback).toEqual(fallback);
  expect((await reopened.node("1+1"))?.text).toBe("sibling summary");
  expect(await reopened.node("0+1")).toBeUndefined();
});

test("does not switch models on provider abort", async () => {
  const f = await fallbackFixture();
  f.complete.mockResolvedValue(fauxAssistantMessage([], { stopReason: "aborted" }));
  const state = await f.open();
  await state.append(0);
  await expect(state.prepare()).rejects.toThrow("aborted");
  expect(f.calledModels(0)).toEqual([primary]);
  expect(state.memory.status().fallback).toBeUndefined();
  expect(await state.node("0+1")).toBeUndefined();
});

test("cancellation during an in-flight fallback does not persist a spurious fallbackError", async () => {
  const f = await fallbackFixture();
  const cancellation = withCancel(context);
  f.complete.mockImplementationOnce(async () => failed("HTTP 503 from the primary"));
  f.complete.mockImplementationOnce(async () => {
    cancellation.cancel(new Error("user stop during fallback"));
    throw new Error("user stop during fallback");
  });
  const state = await f.open();
  await state.append(0);
  await expect(state.memory.prepare(cancellation.context)).rejects.toThrow(
    "user stop during fallback",
  );
  expect(f.calledModels(0)).toEqual([primary, alternate]);
  expect(state.memory.status().fallback).toBeUndefined();
  expect(await state.node("0+1")).toBeUndefined();
});

test("parent Stop / abort takes precedence over a simultaneous provider error", async () => {
  const f = await fallbackFixture();
  const cancellation = withCancel(context);
  f.complete.mockImplementationOnce(async () => {
    cancellation.cancel(new Error("user stop"));
    return failed("HTTP 503 from the primary");
  });
  const state = await f.open();
  await state.append(0);
  await expect(state.memory.prepare(cancellation.context)).rejects.toThrow("user stop");
  expect(f.calledModels(0)).toEqual([primary]);
  expect(state.memory.status().fallback).toBeUndefined();
  expect(await state.node("0+1")).toBeUndefined();
});

test("memory fallback uses explicit configured native effort instead of inheriting primary effort", async () => {
  const f = await fallbackFixture();
  f.complete.mockResolvedValueOnce(failed("HTTP 503"));
  f.complete.mockResolvedValueOnce(fauxAssistantMessage("alternate summary"));

  const withHigh = await f.open({ memoryReasoning: "low", memoryFallbackReasoning: "high" });
  await withHigh.append(0);
  await withHigh.prepare();
  expect(f.complete.mock.calls[1]?.[2]?.reasoning).toBe("high");
  await withHigh.close();

  const fOff = await fallbackFixture();
  fOff.complete.mockResolvedValueOnce(failed("HTTP 503"));
  fOff.complete.mockResolvedValueOnce(fauxAssistantMessage("alternate off summary"));

  const withOff = await fOff.open({ memoryReasoning: "high", memoryFallbackReasoning: "off" });
  await withOff.append(0);
  await withOff.prepare();
  expect(fOff.complete.mock.calls[1]?.[2]?.reasoning).toBeUndefined();
});
