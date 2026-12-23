import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { MemoryFatalError } from "./memory-compression";
import { MemoryIndexDoc, MemoryMaintenanceDoc, MemoryNodesDoc, Rebuild } from "./memory-documents";
import { cleanup, fixture } from "./memory-test-fixture";

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, release: resolve };
}

function leafNumberFromPrompt(prompt: string): number | undefined {
  const matches = [...prompt.matchAll(/leaf-(\d+):/g)];
  if (matches.length !== 1) return undefined;
  return Number(matches[0]![1]);
}

test("failed leaf preserves in-flight sibling commits, stops claiming new leaves, and reuses durable nodes on reopen", async () => {
  const f = await fixture();
  const started = new Map<number, ReturnType<typeof gate>>();
  const release = new Map<number, ReturnType<typeof gate>>();
  for (let i = 0; i < 9; i++) {
    started.set(i, gate());
    release.set(i, gate());
  }
  const siblingAborted = new Map<number, boolean>();
  const firstRunCalls = new Map<number, number>();
  const errors: string[] = [];

  f.models.completeSimple = async (_model, request, options) => {
    const prompt = String(request.messages[1]!.content);
    const id = leafNumberFromPrompt(prompt);
    if (id === undefined) throw new Error(`Unexpected non-leaf call during leaf batch: ${prompt}`);
    firstRunCalls.set(id, (firstRunCalls.get(id) ?? 0) + 1);
    started.get(id)!.release();
    if (id === 0) {
      await Promise.all([1, 2, 3, 4, 5, 6].map((sibling) => started.get(sibling)!.promise));
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "Synthetic provider rejection",
        responseId: "resp-rejected-0",
      });
    }
    await release.get(id)!.promise;
    siblingAborted.set(id, options?.signal?.aborted ?? false);
    return fauxAssistantMessage([fauxText(`summary-leaf-${id}`)]);
  };

  let state = await f.open({
    compress: undefined,
    memoryModel: "faux/faux-1",
    memoryReasoning: "off",
    nodeBytes: 80,
    viewBytes: 10_000,
    retryMs: 1,
    onError: (error) => errors.push(String(error)),
  });
  let openState = state;
  cleanup.push(async () => {
    for (const g of release.values()) g.release();
    await openState.memory.close();
    await openState.harness.close(context);
  });

  await state.main.commit(async (tx) => {
    for (let i = 0; i < 9; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `leaf-${i}:${"x".repeat(120)}`, timestamp: i + 1 }],
      });
    }
  }, context);

  const preparing = state.memory.prepare();
  await vi.waitFor(async () => expect((await state.memory.usage()).incremental.attempts).toBe(1));
  await new Promise((resolve) => setImmediate(resolve));
  // Resolve in-flight siblings out of order after leaf 0 has already failed.
  for (const id of [6, 4, 2, 5, 3, 1]) {
    release.get(id)!.release();
    await Promise.resolve();
  }

  await expect(preparing).rejects.toThrow("Synthetic provider rejection");
  expect(firstRunCalls.get(0)).toBe(1);
  for (let i = 1; i <= 6; i++) {
    expect(firstRunCalls.get(i)).toBe(1);
    expect(siblingAborted.get(i)).toBe(false);
    expect(
      (await state.harness.snapshot(MemoryNodesDoc, state.main.id, `${i}+1`, context))?.text,
    ).toBe(`summary-leaf-${i}`);
  }
  expect(firstRunCalls.has(7)).toBe(false);
  expect(firstRunCalls.has(8)).toBe(false);
  expect((await state.memory.usage()).incremental.attempts).toBe(7);
  for (const missing of ["0+1", "7+1", "8+1", "0+2", "2+2", "4+2", "6+2", "0+4", "4+4", "0+8"]) {
    expect(
      await state.harness.snapshot(MemoryNodesDoc, state.main.id, missing, context),
    ).toBeUndefined();
  }
  expect(
    await state.harness.snapshot(MemoryMaintenanceDoc, state.main.id, context),
  ).toBeUndefined();
  expect(state.memory.status().settled).toBe(0);
  expect((await state.harness.snapshot(MemoryIndexDoc, state.main.id, context))?.viewCount).toBe(0);
  expect(state.memory.status().error).toContain("Synthetic provider rejection");
  expect(errors).toEqual(["Error: Synthetic provider rejection"]);

  // Reopen the SQLite database and verify durable sibling nodes are reused without resummarization.
  await state.memory.close();
  await state.harness.close(context);

  const secondRunLeafCalls: number[] = [];
  let secondRunMergeCalls = 0;
  f.models.completeSimple = async (_model, request) => {
    const prompt = String(request.messages[1]!.content);
    const id = leafNumberFromPrompt(prompt);
    if (id !== undefined) {
      secondRunLeafCalls.push(id);
      return fauxAssistantMessage([fauxText(`summary-leaf-${id}`)]);
    }
    secondRunMergeCalls++;
    return fauxAssistantMessage([fauxText("merged-summary")]);
  };

  state = await f.open({
    compress: undefined,
    memoryModel: "faux/faux-1",
    memoryReasoning: "off",
    nodeBytes: 80,
    viewBytes: 10_000,
    retryMs: 1,
    onError: () => {},
  });
  openState = state;

  await state.memory.prepare();
  expect(secondRunLeafCalls.sort((a, b) => a - b)).toEqual([0, 7, 8]);
  // 0+8 merges 0+4 and 4+4 (> 80 bytes); smaller ancestors fit under nodeBytes directly.
  expect(secondRunMergeCalls).toBe(1);
  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "0+8", context))?.text).toBe(
    "merged-summary",
  );
  expect(state.memory.status()).toMatchObject({
    totalLeaves: 9,
    builtLeaves: 9,
    settled: 9,
    pending: 0,
    error: undefined,
  });
  for (let i = 0; i < 9; i++) {
    expect(
      (await state.harness.snapshot(MemoryNodesDoc, state.main.id, `${i}+1`, context))?.text,
    ).toBe(`summary-leaf-${i}`);
    expect(await state.memory.zoom(i, 1)).toContain(`leaf-${i}:`);
  }
});

test("multiple sibling failures propagate deterministically by lowest node index without unhandled rejections", async () => {
  const f = await fixture();
  const started = Array.from({ length: 4 }, () => gate());
  const failLeaf0 = gate();
  const leaf2Failed = gate();
  const leaf0Failed = gate();
  const releaseSuccess = gate();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const state = await f.open({
    nodeBytes: 80,
    viewBytes: 10_000,
    compress: async (source) => {
      const id = Number(/leaf-(\d+):/.exec(source)![1]);
      started[id]!.release();
      if (id === 2) {
        await Promise.all(started.map((g) => g.promise));
        setImmediate(() => leaf2Failed.release());
        throw new MemoryFatalError("node-2-error");
      }
      if (id === 0) {
        await failLeaf0.promise;
        setImmediate(() => leaf0Failed.release());
        throw new MemoryFatalError("node-0-error");
      }
      await releaseSuccess.promise;
      return `ok-${id}`;
    },
    onError: () => {},
  });
  cleanup.push(async () => {
    process.off("unhandledRejection", onUnhandled);
    failLeaf0.release();
    releaseSuccess.release();
    await state.memory.close();
    await state.harness.close(context);
  });

  await state.main.commit(async (tx) => {
    for (let i = 0; i < 4; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `leaf-${i}:${"x".repeat(120)}`, timestamp: i + 1 }],
      });
    }
  }, context);

  const preparing = state.memory.prepare();
  await leaf2Failed.promise;
  failLeaf0.release();
  await leaf0Failed.promise;
  releaseSuccess.release();

  await expect(preparing).rejects.toThrow("node-0-error");
  await new Promise((resolve) => setImmediate(resolve));
  expect(unhandled).toEqual([]);
  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "1+1", context))?.text).toBe(
    "ok-1",
  );
  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "3+1", context))?.text).toBe(
    "ok-3",
  );
  for (const missing of ["0+1", "2+1", "0+2", "2+2", "0+4"]) {
    expect(
      await state.harness.snapshot(MemoryNodesDoc, state.main.id, missing, context),
    ).toBeUndefined();
  }
  expect(
    await state.harness.snapshot(MemoryMaintenanceDoc, state.main.id, context),
  ).toBeUndefined();
  expect(state.memory.status().settled).toBe(0);
});

test("parent abort cancels in-flight siblings promptly and takes precedence over child failure", async () => {
  const f = await fixture();
  const started = Array.from({ length: 4 }, () => gate());
  const childFailed = gate();
  const teardown = gate();
  const abortedSiblings: number[] = [];

  const state = await f.open({
    nodeBytes: 80,
    viewBytes: 10_000,
    compress: async (source, signal) => {
      const id = Number(/leaf-(\d+):/.exec(source)![1]);
      started[id]!.release();
      if (id === 0) {
        await Promise.all(started.map((g) => g.promise));
        setImmediate(() => childFailed.release());
        throw new MemoryFatalError("child failure");
      }
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => {
          abortedSiblings.push(id);
          reject(signal!.reason);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        void teardown.promise.then(() => {
          signal?.removeEventListener("abort", onAbort);
          reject(new MemoryFatalError("test cleanup release"));
        });
      });
      return "unreachable";
    },
    onError: () => {},
  });
  cleanup.push(async () => {
    teardown.release();
    await state.memory.close();
    await state.harness.close(context);
  });

  await state.main.commit(async (tx) => {
    for (let i = 0; i < 4; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `leaf-${i}:${"x".repeat(120)}`, timestamp: i + 1 }],
      });
    }
  }, context);

  const duringFailure = withCancel(context);
  const running = state.memory.prepare(duringFailure.context);
  await childFailed.promise;
  duringFailure.cancel(new Error("user stop"));

  await expect(running).rejects.toThrow("user stop");
  expect(abortedSiblings.sort((a, b) => a - b)).toEqual([1, 2, 3]);
  for (const missing of ["0+1", "1+1", "2+1", "3+1", "0+2", "2+2", "0+4"]) {
    expect(
      await state.harness.snapshot(MemoryNodesDoc, state.main.id, missing, context),
    ).toBeUndefined();
  }
  expect(
    await state.harness.snapshot(MemoryMaintenanceDoc, state.main.id, context),
  ).toBeUndefined();
  expect(state.memory.status().settled).toBe(0);

  // Pre-aborted parent context does not start any compression work.
  const preAborted = withCancel(context);
  preAborted.cancel(new Error("already stopped"));
  await expect(state.memory.prepare(preAborted.context)).rejects.toThrow("already stopped");
  expect(abortedSiblings).toHaveLength(3);
});

test("parent abort before any child fails cancels all in-flight siblings promptly", async () => {
  const f = await fixture();
  const started = Array.from({ length: 4 }, () => gate());
  const teardown = gate();
  const aborted: number[] = [];

  const state = await f.open({
    nodeBytes: 80,
    viewBytes: 10_000,
    compress: async (source, signal) => {
      const id = Number(/leaf-(\d+):/.exec(source)![1]);
      started[id]!.release();
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => {
          aborted.push(id);
          reject(signal!.reason);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        void teardown.promise.then(() => {
          signal?.removeEventListener("abort", onAbort);
          reject(new MemoryFatalError("test cleanup release"));
        });
      });
      return "unreachable";
    },
    onError: () => {},
  });
  cleanup.push(async () => {
    teardown.release();
    await state.memory.close();
    await state.harness.close(context);
  });

  await state.main.commit(async (tx) => {
    for (let i = 0; i < 4; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `leaf-${i}:${"x".repeat(120)}`, timestamp: i + 1 }],
      });
    }
  }, context);

  const cancellation = withCancel(context);
  const running = state.memory.prepare(cancellation.context);
  await Promise.all(started.map((g) => g.promise));
  cancellation.cancel(new Error("stop before error"));

  await expect(running).rejects.toThrow("stop before error");
  expect(aborted.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
  expect(
    await state.harness.snapshot(MemoryMaintenanceDoc, state.main.id, context),
  ).toBeUndefined();
  expect(state.memory.status().settled).toBe(0);
});

test("ancestor-level failure preserves sibling merge nodes without committing higher ancestors", async () => {
  const f = await fixture();
  const started = [gate(), gate()];
  const merge0Failed = gate();
  const releaseMerge2 = gate();
  let failPair0 = true;
  const mergeCalls: string[] = [];

  const state = await f.open({
    nodeBytes: 80,
    viewBytes: 10_000,
    compress: async (source) => {
      if (source.includes("pair-0-a")) {
        mergeCalls.push("0+2");
        started[0]!.release();
        if (failPair0) {
          await started[1]!.promise;
          setImmediate(() => merge0Failed.release());
          throw new MemoryFatalError("merge-0-failed");
        }
        return "merged-0+2";
      }
      if (source.includes("pair-2-a")) {
        mergeCalls.push("2+2");
        started[1]!.release();
        await releaseMerge2.promise;
        return "merged-2+2";
      }
      mergeCalls.push("0+4");
      return "merged-0+4";
    },
    onError: () => {},
  });
  cleanup.push(async () => {
    releaseMerge2.release();
    await state.memory.close();
    await state.harness.close(context);
  });

  // Each leaf is <= 80 bytes so leaves commit directly and count=2 triggers parallel merges.
  const entries = [
    `pair-0-a ${"a".repeat(35)}`,
    `pair-0-b ${"b".repeat(35)}`,
    `pair-2-a ${"c".repeat(35)}`,
    `pair-2-b ${"d".repeat(35)}`,
  ];
  await state.main.commit(async (tx) => {
    for (let i = 0; i < entries.length; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: entries[i]!, timestamp: i + 1 }],
      });
    }
  }, context);

  const first = state.memory.prepare();
  await merge0Failed.promise;
  releaseMerge2.release();
  await expect(first).rejects.toThrow("merge-0-failed");

  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "2+2", context))?.text).toBe(
    "merged-2+2",
  );
  expect(
    await state.harness.snapshot(MemoryNodesDoc, state.main.id, "0+2", context),
  ).toBeUndefined();
  expect(
    await state.harness.snapshot(MemoryNodesDoc, state.main.id, "0+4", context),
  ).toBeUndefined();
  expect(
    await state.harness.snapshot(MemoryMaintenanceDoc, state.main.id, context),
  ).toBeUndefined();
  expect(state.memory.status().settled).toBe(0);

  failPair0 = false;
  mergeCalls.length = 0;
  await state.memory.prepare();
  // 2+2 is reused from SQLite; only missing 0+2 is compressed (0+4 fits under 80 bytes).
  expect(mergeCalls).toEqual(["0+2"]);
  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "0+2", context))?.text).toBe(
    "merged-0+2",
  );
  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "0+4", context))?.text).toBe(
    "merged-0+2\nmerged-2+2",
  );
  expect(
    (await state.harness.snapshot(MemoryMaintenanceDoc, state.main.id, context))?.settled,
  ).toBe(4);
});

test("rebuild preserves completed sibling nodes without publishing a partial generation", async () => {
  const f = await fixture();
  const started = [gate(), gate()];
  const leaf0Failed = gate();
  const releaseLeaf1 = gate();
  let rebuilding = false;
  let failLeaf0 = true;
  const rebuildCalls: number[] = [];

  const state = await f.open({
    nodeBytes: 80,
    viewBytes: 10_000,
    compress: async (source) => {
      const id = Number(/leaf-(\d+):/.exec(source)?.[1] ?? -1);
      if (!rebuilding) return `gen0-${id}`;
      if (id >= 0) rebuildCalls.push(id);
      if (id === 0 && failLeaf0) {
        started[0]!.release();
        await started[1]!.promise;
        setImmediate(() => leaf0Failed.release());
        throw new MemoryFatalError("rebuild-leaf-0-failed");
      }
      if (id === 1) {
        started[1]!.release();
        await releaseLeaf1.promise;
        return "gen1-1";
      }
      return `gen1-${id}`;
    },
    onError: () => {},
  });
  cleanup.push(async () => {
    releaseLeaf1.release();
    await state.memory.close();
    await state.harness.close(context);
  });

  await state.main.commit(async (tx) => {
    for (let i = 0; i < 2; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `leaf-${i}:${"x".repeat(120)}`, timestamp: i + 1 }],
      });
    }
  }, context);
  await state.memory.prepare();

  rebuilding = true;
  const firstRebuild = state.memory.rebuild();
  await leaf0Failed.promise;
  releaseLeaf1.release();
  await expect(firstRebuild).rejects.toThrow("rebuild-leaf-0-failed");

  expect(
    (await state.harness.snapshot(MemoryNodesDoc, state.main.id, "g1:1+1", context))?.text,
  ).toBe("gen1-1");
  expect(
    await state.harness.snapshot(MemoryNodesDoc, state.main.id, "g1:0+1", context),
  ).toBeUndefined();
  expect(
    await state.harness.snapshot(MemoryNodesDoc, state.main.id, "g1:0+2", context),
  ).toBeUndefined();
  expect((await state.harness.snapshot(Rebuild, state.main.id, context))?.status).toBe("pending");
  expect(
    (await state.harness.snapshot(MemoryIndexDoc, state.main.id, context))?.generation ?? 0,
  ).toBe(0);

  failLeaf0 = false;
  rebuildCalls.length = 0;
  await state.memory.rebuild();
  expect(rebuildCalls).toEqual([0]);
  expect((await state.harness.snapshot(Rebuild, state.main.id, context))?.status).toBe("complete");
  expect((await state.harness.snapshot(MemoryIndexDoc, state.main.id, context))?.generation).toBe(
    1,
  );
  expect(
    (await state.harness.snapshot(MemoryNodesDoc, state.main.id, "g1:0+1", context))?.text,
  ).toBe("gen1-0");
});

test("terminal batch failure stops sibling retries and oversize loops while letting active siblings commit", async () => {
  const f = await fixture();
  const started = Array.from({ length: 5 }, () => gate());
  const leaf1Reported = gate();
  const releaseActive = gate();
  const calls = new Map<number, number>();
  const errors: string[] = [];

  f.models.completeSimple = async (_model, request) => {
    const prompt = String(request.messages[1]!.content);
    const id = leafNumberFromPrompt(prompt);
    if (id === undefined) throw new Error(`Unexpected non-leaf call: ${prompt}`);
    calls.set(id, (calls.get(id) ?? 0) + 1);
    started[id]!.release();
    if (id === 1) {
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "503 Service temporarily unavailable",
      });
    }
    if (id === 0) {
      await Promise.all([...started.map((g) => g.promise), leaf1Reported.promise]);
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "Synthetic terminal rejection",
        responseId: "resp-terminal-0",
      });
    }
    await releaseActive.promise;
    if (id === 2) {
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "503 Service temporarily unavailable",
      });
    }
    if (id === 3) {
      return fauxAssistantMessage([fauxText("y".repeat(120))]);
    }
    return fauxAssistantMessage([fauxText("summary-leaf-4")]);
  };

  const state = await f.open({
    compress: undefined,
    memoryModel: "faux/faux-1",
    memoryReasoning: "off",
    nodeBytes: 80,
    viewBytes: 10_000,
    // Large backoff guarantees failure if leaf 1 sleeps instead of waking on terminal batch error.
    retryMs: 60_000,
    onError: (error) => {
      errors.push(String(error));
      if (String(error).includes("503")) leaf1Reported.release();
    },
  });
  const run = withCancel(context);
  cleanup.push(async () => {
    run.cancel();
    leaf1Reported.release();
    releaseActive.release();
    await state.memory.close();
    await state.harness.close(context);
  });

  await state.main.commit(async (tx) => {
    for (let i = 0; i < 5; i++) {
      await tx.appendEntry(state.main.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `leaf-${i}:${"x".repeat(120)}`, timestamp: i + 1 }],
      });
    }
  }, context);

  const preparing = state.memory.prepare(run.context);
  await vi.waitFor(async () => expect((await state.memory.usage()).incremental.attempts).toBe(2));
  await new Promise((resolve) => setImmediate(resolve));
  releaseActive.release();

  await expect(preparing).rejects.toThrow("Synthetic terminal rejection");
  for (let i = 0; i < 5; i++) expect(calls.get(i)).toBe(1);
  expect((await state.memory.usage()).incremental.attempts).toBe(5);
  expect((await state.harness.snapshot(MemoryNodesDoc, state.main.id, "4+1", context))?.text).toBe(
    "summary-leaf-4",
  );
  for (const missing of ["0+1", "1+1", "2+1", "3+1", "0+2", "2+2", "0+4"]) {
    expect(
      await state.harness.snapshot(MemoryNodesDoc, state.main.id, missing, context),
    ).toBeUndefined();
  }
  expect(state.memory.status().settled).toBe(0);
  expect(state.memory.status().error).toContain("Synthetic terminal rejection");
  // Leaf 1 reported its transient 503 before leaf 0 failed; leaf 2 must not report after stop.
  expect(errors).toEqual([
    "Error: 503 Service temporarily unavailable",
    "Error: Synthetic terminal rejection",
  ]);

  // Verify the serial writer queue is unblocked and subsequent prepare reuses leaf 4.
  const rerunLeafCalls: number[] = [];
  f.models.completeSimple = async (_model, request) => {
    const prompt = String(request.messages[1]!.content);
    const id = leafNumberFromPrompt(prompt);
    if (id !== undefined) {
      rerunLeafCalls.push(id);
      return fauxAssistantMessage([fauxText(`summary-leaf-${id}`)]);
    }
    return fauxAssistantMessage([fauxText("merged")]);
  };
  await state.memory.prepare();
  expect(rerunLeafCalls.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
  expect(state.memory.status()).toMatchObject({
    totalLeaves: 5,
    builtLeaves: 5,
    settled: 5,
    pending: 0,
    error: undefined,
  });
});
