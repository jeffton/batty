import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import { MemoryFatalError, MemoryRetryStoppedError } from "./memory-compression";
import type { MemoryOperation } from "./memory-usage";
import { key, type Part } from "./memory-view";

type BuildNode = (
  part: Part,
  context: Context,
  generation: number,
  operation: MemoryOperation,
  force: boolean,
  retrySignal: AbortSignal,
) => Promise<void>;

export function createMemoryBatches(
  build: BuildNode,
  rebuiltLeaf: (id: number, context: Context) => Promise<void>,
) {
  let history = new AbortController();

  async function buildRange(
    start: number,
    end: number,
    count: number,
    context: Context,
    generation: number,
    operation: MemoryOperation,
    repairs?: Set<string>,
  ) {
    if (start + count > end) return;
    let next = start;
    const failures = new Map<number, unknown>();
    const stopRetries = new AbortController();
    async function buildCurrent(part: Part) {
      const force = repairs?.has(key(part)) ?? false;
      while (!stopRetries.signal.aborted) {
        const { signal } = history;
        try {
          await build(
            part,
            withAbortSignal(signal, context),
            generation,
            operation,
            force,
            stopRetries.signal,
          );
          return;
        } catch (error) {
          if (operation !== "incremental" || !signal.aborted || error !== signal.reason)
            throw error;
          context.abortSignal?.throwIfAborted();
        }
      }
    }
    try {
      const workers = Array.from({ length: 7 }, async () => {
        while (failures.size === 0) {
          context.abortSignal?.throwIfAborted();
          const id = next;
          next += count;
          if (id + count > end) return;
          try {
            await buildCurrent({ start: id, count });
            if (operation === "rebuild" && count === 1) await rebuiltLeaf(id, context);
          } catch (reason) {
            if (reason instanceof MemoryRetryStoppedError) return;
            failures.set(id, reason);
            stopRetries.abort();
            return;
          }
        }
      });
      await Promise.allSettled(workers);
      context.abortSignal?.throwIfAborted();
      if (failures.size) throw failures.get(Math.min(...failures.keys()));
    } finally {
      stopRetries.abort();
    }
  }

  return {
    buildRange,
    get signal() {
      return history.signal;
    },
    invalidate(reason: string) {
      history.abort(new MemoryFatalError(reason));
      history = new AbortController();
    },
  };
}
