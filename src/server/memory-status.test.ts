import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { setImmediate } from "node:timers/promises";
import { MemoryNodesDoc } from "./memory-documents";
import { MemoryFatalError } from "./memory-compression";
import { cleanup, fixture } from "./memory-test-fixture";

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, release: resolve };
}

test("background failure leaves the successful main task intact and clears only after memory catches up", async () => {
  const f = await fixture();
  let failing = true;
  let holdMerge = true;
  const mergeStarted = gate();
  const merge = gate();
  const errors: string[] = [];
  const state = await f.open({
    nodeBytes: 80,
    compress: async (source) => {
      if (failing) throw new MemoryFatalError("Invalid prompt");
      if (source.includes("summary") && holdMerge) {
        mergeStarted.release();
        await merge.promise;
      }
      return `summary ${"x".repeat(50)}`;
    },
    onError: (error) => errors.push(String(error)),
  });
  cleanup.push(async () => {
    merge.release();
    await state.memory.close();
    await state.harness.close(context);
  });
  f.faux.setResponses([
    fauxAssistantMessage([fauxText("first answer ".repeat(20))]),
    fauxAssistantMessage([fauxText("second answer ".repeat(20))]),
  ]);
  const first = await state.main.submit(
    { type: "input", content: "first input ".repeat(20) },
    context,
  );
  expect((await first.wait(context)).status).toBe("done");
  await vi.waitFor(() => expect(state.memory.status().error).toContain("Invalid prompt"));
  expect(state.memory.status().pending).toBeGreaterThan(0);
  expect(errors).toHaveLength(1);
  failing = false;
  const second = await state.main.submit({ type: "input", content: "continue" }, context);
  expect((await second.wait(context)).status).toBe("done");
  await state.memory.sync();
  const settling = state.memory.settle();
  await mergeStarted.promise;
  // Successful leaf writes must not hide an error while the failed prefix is unpublished.
  expect(state.memory.status().error).toContain("Invalid prompt");
  expect(state.memory.status().pending).toBeGreaterThan(0);
  holdMerge = false;
  merge.release();
  await settling;
  await vi.waitFor(() => {
    expect(state.memory.status().pending).toBe(0);
    expect(state.memory.status().error).toBeUndefined();
  });
  expect((await first.status(context)).status).toBe("done");
  expect(errors).toEqual(["Error: Invalid prompt"]);
});

test.each(["abort", "late result"])(
  "rewind resumes preparation without a new turn or a stale summary: %s",
  async (mode) => {
    const f = await fixture();
    const started = gate();
    const finish = gate();
    const errors: unknown[] = [];
    const sources: string[] = [];
    const { main, memory, harness } = await f.open({
      nodeBytes: 100,
      compress: async (source, signal) => {
        sources.push(source);
        if (!source.includes("discarded")) return "retained summary";
        started.release();
        if (mode === "late result") {
          await finish.promise;
          return "stale summary";
        }
        return new Promise<never>((_, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        });
      },
      onError: (error) => errors.push(error),
    });
    cleanup.push(async () => {
      finish.release();
      await memory.close();
      await harness.close(context);
    });
    f.faux.setResponses([fauxAssistantMessage("kept reply"), fauxAssistantMessage("later reply")]);
    const submit = async (content: string) => {
      await (await main.submit({ type: "input", content }, context)).wait(context);
      await main.waitForIdle(context);
      return (await main.entries({}, 1, undefined, context)).items[0]!.id;
    };
    const after = await submit("kept input");
    await memory.prepare();
    const through = await submit("discarded ".repeat(30));
    await started.promise;
    expect(memory.status().pending).toBe(2);
    await memory.sync();
    if (mode === "late result") {
      const commit = main.commit.bind(main);
      vi.spyOn(main, "commit").mockImplementationOnce(async (apply, ctx) => {
        const result = await commit(apply, ctx);
        finish.release();
        await setImmediate();
        return result;
      });
    }
    await memory.rewind({ after, through }, context);
    await vi.waitFor(() => {
      expect(memory.status()).toMatchObject({ pending: 0, settled: 4, error: undefined });
    });
    expect(errors).toEqual([]);
    expect(sources.filter((source) => source.includes("discarded"))).toHaveLength(1);
    expect((await harness.snapshot(MemoryNodesDoc, main.id, "2+1", context))?.text).toContain(
      "Rewound by the user",
    );
  },
);

test("a real failure on resumed preparation remains visible and blocks publication", async () => {
  const f = await fixture();
  const started = gate();
  const errors: unknown[] = [];
  const failure = new MemoryFatalError("Memory model unavailable");
  const run = withCancel(context);
  let calls = 0;
  const { main, memory, harness } = await f.open({
    compress: async (_, signal) => {
      if (++calls > 1) throw failure;
      started.release();
      return new Promise<never>((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
    },
    onError: (error) => errors.push(error),
  });
  cleanup.push(async () => {
    run.cancel();
    await memory.close();
    await harness.close(context);
  });
  const first = await main.commit(async (tx) => {
    const entry = await tx.appendEntry(main.id, {
      kind: "pi.user",
      model: [{ role: "user", content: "exclude", timestamp: 1 }],
    });
    await tx.appendEntry(main.id, {
      kind: "pi.user",
      model: [{ role: "user", content: "retained ".repeat(30), timestamp: 2 }],
    });
    return entry.id;
  }, context);
  const preparation = memory.prepare(run.context);
  await started.promise;
  await memory.excludeRanges([{ after: 0, through: first }], context);
  await expect(preparation).rejects.toBe(failure);
  expect(errors).toEqual([failure]);
  expect(memory.status()).toMatchObject({ pending: 2, settled: 0, error: String(failure) });
});

test("cached nodes clear a publication error when the prefix is successfully settled", async () => {
  const f = await fixture();
  let failPublication = true;
  const errors: string[] = [];
  const state = await f.open({
    onProgress: () => {
      if (failPublication) throw new Error("Publication interrupted");
    },
    onError: (error) => errors.push(String(error)),
  });
  cleanup.push(async () => {
    await state.memory.close();
    await state.harness.close(context);
  });
  f.faux.setResponses([fauxAssistantMessage([fauxText("answer ".repeat(30))])]);
  expect(
    (
      await (
        await state.main.submit({ type: "input", content: "input ".repeat(30) }, context)
      ).wait(context)
    ).status,
  ).toBe("done");
  await vi.waitFor(() => expect(state.memory.status().error).toContain("Publication interrupted"));
  const compressions = f.compressions();
  failPublication = false;
  await state.memory.settle();
  expect(f.compressions()).toBe(compressions);
  expect(state.memory.status()).toMatchObject({ pending: 0, error: undefined });
  expect(errors).toEqual(["Error: Publication interrupted"]);
});

test("a recovered retry clears its error after successful maintenance", async () => {
  const f = await fixture();
  const retryStarted = gate();
  const retry = gate();
  let calls = 0;
  const state = await f.open({
    retryMs: 1,
    compress: async () => {
      if (++calls === 1) throw new Error("Temporary failure");
      retryStarted.release();
      await retry.promise;
      return "summary";
    },
    onError: () => {},
  });
  cleanup.push(async () => {
    retry.release();
    await state.memory.close();
    await state.harness.close(context);
  });
  await state.main.commit(
    (tx) =>
      tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: "original ".repeat(30), timestamp: 1 }],
      }),
    context,
  );
  const prepared = state.memory.prepare();
  await retryStarted.promise;
  expect(state.memory.status().error).toContain("Temporary failure");
  retry.release();
  await prepared;
  expect(state.memory.status()).toMatchObject({ pending: 0, error: undefined });
  await state.memory.settle();
  expect(calls).toBe(2);
  expect(state.memory.status().error).toBeUndefined();
});
