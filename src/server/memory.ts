import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal, withCancel } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { AntigravityMemoryOptions } from "./antigravity-memory";
import { getMemoryModel, type MemoryModelRef } from "./memory-model";
import {
  LiveDoc,
  ProviderDoc,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type Harness,
  type Storage,
} from "@earendil-works/pi-durable";
import type { MemorySearch, MemorySearchOptions } from "./memory-search";
import { ByteCache } from "../shared/byte-cache";
import {
  MemoryUsageDoc,
  accountMemoryCall,
  emptyMemoryUsage,
  type MemoryCall,
  type MemoryFallback,
} from "./memory-usage";
import { projectEntry, type MemoryLeaf } from "./memory-projection";
import {
  key,
  fitView,
  renderView,
  utf8Bytes,
  VIEW_BYTES,
  type Part,
  type ViewBatch,
} from "./memory-view";
import { isMemoryNoise, stripNoiseClauses } from "./memory-noise";
import {
  createMemoryCompressor,
  MemoryFatalError,
  MemoryRetryStoppedError,
  NODE_BYTES,
} from "./memory-compression";
import { createMemoryReader } from "./memory-reader";
import { createMemoryRequests } from "./memory-requests";
import {
  countThrough,
  contextParts,
  snapshotView,
  captureMemorySnapshot,
  workerMemoryView,
} from "./memory-snapshot";
import { excludeRanges, rewind, type ExcludeRangeSelection, type RewindSelection } from "./rewind";
import {
  Leaves,
  Generations,
  GenerationCounter,
  Rebuild,
  MemoryIndexDoc as Index,
  MemoryMaintenanceDoc as Maintenance,
  MemoryNodesDoc as Nodes,
  type MemoryIndex,
  type MemoryRebuild,
} from "./memory-documents";

export { projectEntry, type MemoryLeaf } from "./memory-projection";
export {
  fitView,
  renderView,
  utf8Bytes,
  VIEW_BYTES,
  type Part,
  type ViewBatch,
} from "./memory-view";
export { isMemoryNoise, stripNoiseClauses } from "./memory-noise";
export { COMPACT_PROMPT, compactPrompt, MASTER_PROMPT, VIEW_DOC } from "./memory-prompts";
export { NODE_BYTES } from "./memory-compression";
export { MemoryIndexDoc, MemoryMaintenanceDoc, MemoryNodesDoc } from "./memory-documents";

export type MemoryConfig = {
  memoryLanguage?: string;
  memoryModel?: MemoryModelRef;
  memoryFallbackModel?: string;
  memoryFallbackReasoning?: string;
  memoryReasoning?: string;
  nodeBytes?: number;
  viewBytes?: number;
  sessionTailBytes?: number;
  retryMs?: number;
  onError?: (error: unknown) => void;
  onProgress?: (progress: { completed: number; total: number; nodes: number }) => void;
  compress?: (source: string, signal?: AbortSignal) => Promise<string>;
  antigravity?: AntigravityMemoryOptions;
  noiseBackupDir?: string;
  rebuildRequested?: boolean;
};

export function createMemory(
  config: MemoryConfig,
  models: Models,
  resolveFallback = (id: string) => getMemoryModel(models, id),
) {
  let harness: Harness;
  let main: Conversation;
  let index: MemoryIndex;
  let loaded = false;
  let rootSessionId: string;
  let lastError: string | undefined;
  let lastFallback: MemoryFallback | undefined;
  let historyChanged = new AbortController();
  const background = withCancel(BACKGROUND_CONTEXT);
  let unsubscribe = () => {};
  let unsubscribeClose = () => {};
  let storage: Storage;
  let searchIndex: MemorySearch | undefined;
  async function indexSearch(context: Context) {
    if (!searchIndex) return;
    let next = await searchIndex.cursor(main.id);
    while (next < index.count) {
      context.abortSignal?.throwIfAborted();
      const leaves: MemoryLeaf[] = [];
      for (let id = next; id < Math.min(next + 128, index.count); id++)
        leaves.push(await leafAt(id, context));
      await searchIndex.append(main.id, next, leaves);
      next += leaves.length;
    }
  }
  async function search(options: MemorySearchOptions, context = BACKGROUND_CONTEXT) {
    return exclusive(async () => {
      if (!searchIndex) throw new Error("Memory search index is not configured");
      await syncTo(Number.MAX_SAFE_INTEGER, context);
      await indexSearch(context);
      return searchIndex.search(main.id, options);
    });
  }
  const cache = new ByteCache<MemoryLeaf | { text: string }>(2 * 1024 * 1024, (value) =>
    utf8Bytes(JSON.stringify(value)),
  );
  let maintenance: { generation: number; settled: number };
  let treeWrites = 0;
  let preparationTarget = 0;
  // Only the current overview is pinned; cold branches never enter Pi's tracker cache.
  let overviewNodes = new Map<string, string>();
  let overviewParts: Part[] = [];
  let overviewGeneration = 0;
  async function readTree<T extends MemoryLeaf | { text: string }>(
    kind: string,
    name: string,
    context: Context,
  ): Promise<T | undefined> {
    const cacheKey = `${kind}:${name}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached as T;
    const record = await storage.findDocument(
      { kind, scope: { kind: "conversation", conversationId: main.id }, key: name },
      "current",
      context,
    );
    if (!record) return undefined;
    const value = (await storage.document(record.id, "current", context))!.value as T;
    cache.set(cacheKey, value);
    return value;
  }
  const leafAt = async (id: number, context: Context) =>
    (await readTree<MemoryLeaf>(Leaves.definition.kind, String(id), context))!;
  const parents = new Map<number, { parent: number; count: number } | null>();
  async function nodeAt(
    part: Part,
    context: Context,
    generation = index.generation ?? 0,
  ): Promise<string | undefined> {
    for (;;) {
      const node = await readTree<{ text: string }>(
        Nodes.definition.kind,
        storedKey(part, generation),
        context,
      );
      if (node !== undefined) return node.text;
      if (!parents.has(generation)) {
        const descriptor = await harness.snapshot(
          Generations,
          main.id,
          String(generation),
          context,
        );
        parents.set(generation, descriptor ? { ...descriptor } : null);
      }
      const parent = parents.get(generation)!;
      if (parent === null || part.start + part.count > parent.count) return undefined;
      generation = parent.parent;
    }
  }
  async function releaseTrackers(force = false) {
    // Pi exposes one mutation-line-safe unload operation. Observers subscribe to
    // publications, not tracker identity; unloading does not detach them.
    if (++treeWrites >= 64 || force) {
      treeWrites = 0;
      await (harness as Harness & { unloadDocuments(): Promise<void> }).unloadDocuments();
    }
  }
  async function fitParts(
    parts: Part[],
    total: number,
    context: Context,
    generation = index.generation ?? 0,
    batch: ViewBatch = index,
  ) {
    const available = new Map<string, string>();
    let result = parts;
    for (;;) {
      for (const part of result) {
        const text = await nodeAt(part, context, generation);
        if (text !== undefined) available.set(key(part), text);
      }
      for (let i = 0; i + 1 < result.length; i++) {
        const a = result[i]!,
          b = result[i + 1]!;
        if (a.count === b.count && a.start % (a.count * 2) === 0 && b.start === a.start + a.count) {
          const parent = { start: a.start, count: a.count * 2 };
          const text = await nodeAt(parent, context, generation);
          if (text !== undefined) available.set(key(parent), text);
        }
      }
      const next = fitView(result, total, available, budget, batch);
      if (next.length === result.length) return next;
      result = next;
    }
  }
  async function refreshOverview(context: Context) {
    const current = new Map<string, string>();
    const parts = index.parts.map((part) => ({ ...part }));
    const generation = index.generation ?? 0;
    for (const part of parts) {
      const text = await nodeAt(part, context, generation);
      if (text !== undefined) current.set(key(part), text);
    }
    // Publish one coherent generation to workers while maintenance is running.
    overviewNodes = current;
    overviewParts = parts;
    overviewGeneration = generation;
  }
  let serial: Promise<unknown> = Promise.resolve();
  let writer: Promise<unknown> = Promise.resolve();
  const writeExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = writer.then(operation);
    writer = result.catch(() => undefined);
    return result;
  };
  let rebuilding: Promise<void> | undefined;
  let rebuildError: string | undefined;
  let rebuildProgress:
    | { generation: number; total: number; completed: number; excluded: number }
    | undefined;
  const storedKey = (part: Part, generation = index.generation ?? 0) =>
    generation === 0 ? key(part) : `g${generation}:${key(part)}`;
  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = serial.then(operation);
    serial = result.catch(() => undefined);
    return result;
  };
  const report = (error: unknown) => {
    lastError = String(error);
    (config.onError ?? ((failure: unknown) => console.error("OptChat:", failure)))(error);
  };
  const nodeBytes = config.nodeBytes ?? NODE_BYTES;
  const budget = config.viewBytes ?? VIEW_BYTES;
  async function load(context: Context) {
    if (loaded) return;
    const stored = await harness.snapshot(Index, main.id, context);
    index = stored ? structuredClone(stored) : { count: 0, cursor: 0, viewCount: 0, parts: [] };
    lastFallback = (await harness.snapshot(MemoryUsageDoc, main.id, context))?.fallback;
    const checkpoint = await harness.snapshot(Maintenance, main.id, context);
    maintenance =
      checkpoint && checkpoint.generation === (index.generation ?? 0)
        ? structuredClone(checkpoint)
        : { generation: index.generation ?? 0, settled: 0 };
    await refreshOverview(context);
    loaded = true;
  }
  async function syncTo(maximum: number, context: Context) {
    await load(context);
    const range = {
      order: "ascending" as const,
      minEntryId: (index.cursor + 1) as EntryId,
      maxEntryId: maximum as EntryId,
    };
    let cursor;
    do {
      const page = await main.entries(range, 500, cursor, context);
      for (const entry of page.items) {
        const projected = projectEntry(entry);
        await main.commit(async (tx) => {
          const draft = await tx.doc(Index, main.id);
          if (draft.cursor >= entry.id) return;
          for (const leaf of projected) {
            await tx.doc(Leaves, main.id, String(draft.count), leaf);
            draft.count++;
          }
          draft.cursor = entry.id;
        }, context);
        for (const leaf of projected) {
          cache.set(`${Leaves.definition.kind}:${index.count}`, leaf);
          index.count++;
        }
        index.cursor = entry.id;
        await releaseTrackers();
      }
      cursor = page.next;
    } while (cursor);
  }
  async function recordMemoryCall(call: MemoryCall) {
    try {
      // The inference has already happened: persist accounting even when its caller aborts.
      await main.commit(async (tx) => {
        const totals = await tx.doc(MemoryUsageDoc, main.id);
        totals.since ??= call.startedAt;
        accountMemoryCall(totals[call.operation], call);
        if (call.fallback && (!totals.fallback || call.fallback.at >= totals.fallback.at)) {
          totals.fallback = call.fallback;
        }
        await tx.appendEntry(main.id, {
          kind: "batty.memory-call",
          data: { ...call, usage: call.usage ? { ...call.usage } : null },
        });
      }, BACKGROUND_CONTEXT);
      if (call.fallback && (!lastFallback || call.fallback.at >= lastFallback.at))
        lastFallback = call.fallback;
    } catch (error) {
      throw new MemoryFatalError(`Unable to persist memory usage accounting: ${String(error)}`, {
        cause: error,
      });
    }
  }
  async function childText(part: Part, context: Context, generation: number) {
    const text = await nodeAt(part, context, generation);
    if (text === undefined)
      throw new MemoryFatalError(`Missing memory child ${storedKey(part, generation)}`);
    return text;
  }
  async function nodeSource(
    part: Part,
    context: Context,
    child: (part: Part) => string | Promise<string>,
  ) {
    const retained = contextParts(part, index.closedTasks);
    if (!retained.length) return "note: Rewound by the user; original in history.";
    if (part.count === 1) {
      const leaf = await leafAt(part.start, context);
      return isMemoryNoise(leaf) ? "" : `${leaf.kind}: ${leaf.text}`;
    }
    const count = part.count / 2;
    const parts =
      retained[0] === part
        ? [
            { start: part.start, count },
            { start: part.start + count, count },
          ]
        : retained;
    const texts = [];
    for (const item of parts) texts.push(await child(item));
    return texts.filter(Boolean).join("\n");
  }
  async function build(
    part: Part,
    context: Context,
    generation = index.generation ?? 0,
    operation: MemoryCall["operation"] = "incremental",
    force = false,
    retrySignal?: AbortSignal,
  ) {
    const existing = await nodeAt(part, context, generation);
    if (!force && existing !== undefined) return;
    context = withAbortSignal(historyChanged.signal, context);
    const source = await nodeSource(part, context, (child) =>
      childText(child, context, generation),
    );
    const text = await compress(
      source.trim(),
      context,
      { ...part, operation, generation },
      false,
      retrySignal,
    );
    await main.commit(async (tx) => {
      (await tx.doc(Nodes, main.id, storedKey(part, generation), { text })).text = text;
    }, context);
    cache.set(`${Nodes.definition.kind}:${storedKey(part, generation)}`, { text });
    await releaseTrackers();
  }
  async function publishPrefix(
    expected: { generation: number; settled: number },
    next: { settled: number; viewCount: number; parts: Part[]; merging?: boolean },
    context: Context,
  ) {
    await exclusive(async () => {
      await main.commit(async (tx) => {
        const draft = await tx.doc(Index, main.id);
        const checkpoint = await tx.doc(Maintenance, main.id);
        if (
          (draft.generation ?? 0) !== expected.generation ||
          checkpoint.generation !== expected.generation ||
          checkpoint.settled !== expected.settled
        )
          throw new Error("Memory checkpoint changed during maintenance");
        draft.viewCount = next.viewCount;
        draft.parts = next.parts;
        draft.merging = next.merging;
        checkpoint.settled = next.settled;
      }, context);
      index.viewCount = next.viewCount;
      index.parts = next.parts;
      index.merging = next.merging;
      maintenance = { generation: expected.generation, settled: next.settled };
      await refreshOverview(context);
      await releaseTrackers(true);
    });
  }
  async function allocateGeneration(context: Context) {
    const rebuild = await harness.snapshot(Rebuild, main.id, context);
    return main.commit(async (tx) => {
      const counter = await tx.doc(GenerationCounter, main.id);
      const generation = Math.max(
        counter.next,
        (index.generation ?? 0) + 1,
        (rebuild?.generation ?? 0) + 1,
      );
      counter.next = generation + 1;
      return generation;
    }, context);
  }
  async function cleanLegacyNoise(context: Context) {
    const parent = index.generation ?? 0;
    const generation = await allocateGeneration(context);
    await main.commit(async (tx) => {
      await tx.doc(Generations, main.id, String(generation), { parent, count: index.viewCount });
    }, context);
    parents.set(generation, { parent, count: index.viewCount });
    const total = index.viewCount;
    for (let id = maintenance.settled; id < total; id++)
      await repairLegacyNoise(id, generation, total, context);
    await exclusive(async () => {
      await main.commit(async (tx) => {
        const draft = await tx.doc(Index, main.id);
        if ((draft.generation ?? 0) !== parent)
          throw new Error("Memory generation changed during cleanup");
        draft.generation = generation;
        const checkpoint = await tx.doc(Maintenance, main.id);
        checkpoint.generation = generation;
        checkpoint.settled = total;
      }, context);
      index.generation = generation;
      maintenance = { generation, settled: total };
      await refreshOverview(context);
    });
  }
  async function repairLegacyNoise(
    id: number,
    generation: number,
    total: number,
    context: Context,
  ) {
    const leaf = await leafAt(id, context);
    if (!isMemoryNoise(leaf)) return;
    for (let count = 1; count <= total; count *= 2) {
      const part = { start: Math.floor(id / count) * count, count };
      const existing = await nodeAt(part, context, generation);
      if (existing === undefined) continue;
      let text = "";
      if (count > 1) {
        const left = (await nodeAt({ start: part.start, count: count / 2 }, context, generation))!;
        const right = (await nodeAt(
          { start: part.start + count / 2, count: count / 2 },
          context,
          generation,
        ))!;
        text = !left ? right : !right ? left : stripNoiseClauses(existing);
        if (!text && (left || right)) text = [left, right].filter(Boolean).join("; ");
      }
      if (text === existing) continue;
      await main.commit(async (tx) => {
        (await tx.doc(Nodes, main.id, storedKey(part, generation), { text })).text = text;
      }, context);
      cache.set(`${Nodes.definition.kind}:${storedKey(part, generation)}`, { text });
      await releaseTrackers();
    }
  }
  async function buildRange(
    start: number,
    end: number,
    count: number,
    context: Context,
    generation: number,
    operation: MemoryCall["operation"],
    repairs?: Set<string>,
  ) {
    if (start + count > end) return;
    let next = start;
    const failures = new Map<number, unknown>();
    const stopRetries = new AbortController();
    try {
      const workers = Array.from({ length: 7 }, async () => {
        while (failures.size === 0) {
          context.abortSignal?.throwIfAborted();
          const id = next;
          next += count;
          if (id + count > end) return;
          try {
            await build(
              { start: id, count },
              context,
              generation,
              operation,
              repairs?.has(key({ start: id, count })),
              stopRetries.signal,
            );
            if (operation === "rebuild" && count === 1) {
              rebuildProgress!.completed++;
              if (isMemoryNoise(await leafAt(id, context))) rebuildProgress!.excluded++;
            }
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
  async function settleNow(context: Context, total = index.count) {
    preparationTarget = Math.max(preparationTarget, total);
    // Legacy cleanup writes into a new generation, never into a run's pinned tree.
    if (maintenance.settled < index.viewCount) await cleanLegacyNoise(context);
    while (maintenance.settled < total) {
      const expected = { ...maintenance };
      const start = expected.settled;
      const end = Math.min(start + 64, total);
      const generation = expected.generation;
      await buildRange(start, end, 1, context, generation, "incremental");
      for (let count = 2; count <= end; count *= 2)
        await buildRange(
          Math.floor(start / count) * count,
          end,
          count,
          context,
          generation,
          "incremental",
        );
      const parts = index.parts.map((part) => ({ ...part }));
      for (let id = index.viewCount; id < end; id++) parts.push({ start: id, count: 1 });
      const viewCount = Math.max(index.viewCount, end);
      const batch: ViewBatch = { merging: index.merging };
      const fitted = await fitParts(parts, viewCount, context, generation, batch);
      config.onProgress?.({ completed: viewCount, total, nodes: cache.size });
      await publishPrefix(
        expected,
        { settled: end, viewCount, parts: fitted, merging: batch.merging },
        context,
      );
    }
    if (maintenance.settled >= total) lastError = undefined;
  }
  const reportRebuild = (error: unknown) => {
    if (background.context.abortSignal?.aborted) return;
    rebuildError = String(error);
    (config.onError ?? ((failure: unknown) => console.error("OptChat rebuild:", failure)))(error);
  };
  async function rebuildAll() {
    const context = background.context;
    const job = await exclusive(async () => {
      await load(context);
      await syncTo(Number.MAX_SAFE_INTEGER, context);
      const existing = await harness.snapshot(Rebuild, main.id, context);
      if (existing) return existing.status === "pending" ? structuredClone(existing) : undefined;
      const candidate: MemoryRebuild = {
        generation: await allocateGeneration(context),
        baseGeneration: index.generation ?? 0,
        total: index.count,
        status: "pending",
      };
      if (config.noiseBackupDir) {
        await mkdir(config.noiseBackupDir, { recursive: true, mode: 0o700 });
        await chmod(config.noiseBackupDir, 0o700);
        await writeFile(
          path.join(config.noiseBackupDir, `rebuild-${main.id}-${Date.now()}.json`),
          JSON.stringify({ index }),
          { mode: 0o600, flag: "wx" },
        );
      }
      let excluded = 0,
        longLeaves = 0;
      for (let id = 0; id < candidate.total; id++) {
        const leaf = await leafAt(id, context);
        if (isMemoryNoise(leaf)) excluded++;
        else if (utf8Bytes(`${leaf.kind}: ${leaf.text}`) > nodeBytes) longLeaves++;
      }
      console.log("OptChat full rebuild dry-run:", {
        total: candidate.total,
        excluded,
        longLeaves,
        modelCallsUpperBound: longLeaves + candidate.total - 1,
        generation: candidate.generation,
      });
      await main.commit(
        async (tx) => Object.assign(await tx.doc(Rebuild, main.id), candidate),
        context,
      );
      return candidate;
    });
    if (!job) return;
    rebuildError = undefined;
    rebuildProgress = {
      generation: job.generation,
      total: job.total,
      completed: 0,
      excluded: 0,
    };
    // Honor already-persisted repairs, including ancestors of previously replaced
    // children. Size alone is not corruption: shortest complete candidates may
    // exceed the target and must be reused on resume.
    const repairs = new Set(job.repairs ?? []);
    // Scan all levels on resume; valid durable nodes are reused, while missing
    // nodes and the persisted repair closure are rebuilt bottom-up.
    for (let count = 1; count <= job.total; count *= 2) {
      await buildRange(0, job.total, count, context, job.generation, "rebuild", repairs);
    }
    // Validate every node, not just the overview, before atomic publication.
    for (let count = 1; count <= job.total; count *= 2) {
      for (let start = 0; start + count <= job.total; start += count) {
        await childText({ start, count }, context, job.generation);
      }
    }
    let parts: Part[] = [];
    const batch: ViewBatch = {};
    for (let start = 0; start < job.total; start++) {
      parts.push({ start, count: 1 });
      parts = await fitParts(parts, start + 1, context, job.generation, batch);
    }
    await exclusive(async () => {
      await main.commit(async (tx) => {
        const draft = await tx.doc(Index, main.id);
        if ((draft.generation ?? 0) !== (job.baseGeneration ?? job.generation - 1))
          throw new Error("Memory generation changed during rebuild");
        draft.generation = job.generation;
        draft.viewCount = job.total;
        draft.parts = parts;
        draft.merging = batch.merging;
        (await tx.doc(Rebuild, main.id)).status = "complete";
        Object.assign(await tx.doc(Maintenance, main.id), {
          generation: job.generation,
          settled: job.total,
        });
      }, context);
      index.generation = job.generation;
      index.viewCount = job.total;
      index.parts = parts;
      index.merging = batch.merging;
      maintenance = { generation: job.generation, settled: job.total };
      await refreshOverview(context);
      console.log("OptChat full rebuild activated:", rebuildProgress);
      // Include messages admitted while the isolated generation was building.
      await syncTo(Number.MAX_SAFE_INTEGER, context);
    });
    await settleNow(context);
  }
  const sync = (context = BACKGROUND_CONTEXT) =>
    exclusive(async () => {
      await syncTo(Number.MAX_SAFE_INTEGER, context);
    });
  const settle = (context = BACKGROUND_CONTEXT) =>
    writeExclusive(async () => {
      await exclusive(() => load(context));
      await settleNow(context);
      return renderView(overviewParts, overviewNodes);
    }).catch((error) => {
      report(error);
      throw error;
    });

  async function captureView(maximum: number, context: Context, count = Number.MAX_SAFE_INTEGER) {
    await syncTo(maximum, context);
    return captureMemorySnapshot(
      {
        count: Math.min(index.count, count),
        prepared: index.viewCount,
        generation: overviewGeneration,
        parts: overviewParts,
        closedTasks: index.closedTasks,
        leaf: leafAt,
        node: childText,
      },
      maximum,
      context,
    );
  }
  async function archiveView(maximum: number) {
    return writeExclusive(async () => {
      const context = background.context;
      const captured = await exclusive(() => captureView(maximum, context));
      await settleNow(context, captured.snapshot.count);
      const prepared = await exclusive(() => captureView(maximum, context));
      if (prepared.snapshot.count !== prepared.snapshot.prepared)
        throw new Error("Session archive prefix is not fully prepared");
      return { view: snapshotView(prepared.view, prepared.snapshot), snapshot: prepared.snapshot };
    });
  }
  const compress = createMemoryCompressor(
    config,
    models,
    recordMemoryCall,
    report,
    resolveFallback,
  );
  const { zoom, zoomOutput, date, browserOverview, browserNode } = createMemoryReader({
    load,
    getIndex: () => index,
    getOverview: () => ({ parts: overviewParts, generation: overviewGeneration }),
    leafAt,
    nodeAt,
    entry: (id, context) => storage.entry(main.id, id, context),
  });
  const requests = createMemoryRequests({
    main: () => main,
    harness: () => harness,
    rootSessionId: () => rootSessionId,
    closedTasks: () => index.closedTasks,
    archiveView,
    workerView: (context, pinned) =>
      exclusive(async () => {
        // Upgrade compression without moving the worker's historical boundary.
        const captured = await captureView(Number.MAX_SAFE_INTEGER, context, pinned?.count);
        return {
          view: workerMemoryView(captured.view, captured.snapshot),
          snapshot: captured.snapshot,
        };
      }),
    readyArchive: async (maximum, context) =>
      exclusive(async () => {
        const captured = await captureView(maximum, context);
        return captured.snapshot.count === captured.snapshot.prepared
          ? { view: snapshotView(captured.view, captured.snapshot), snapshot: captured.snapshot }
          : undefined;
      }),
    sessionTailBytes: config.sessionTailBytes,
    zoom: zoomOutput,
    search,
    recall: async (prompt, recent, before, visible, context) =>
      exclusive(async () => {
        if (!searchIndex) return "";
        await syncTo(Number.MAX_SAFE_INTEGER, context);
        await indexSearch(context);
        return (
          await searchIndex.recall(main.id, prompt, recent, before, visible, index.closedTasks)
        ).text;
      }),
    report,
  });
  const applyRewind = (target: RewindSelection, context: Context) =>
    exclusive(async () => {
      const closed = await rewind(
        main,
        target,
        index.closedTasks,
        async (entry) => {
          await syncTo(entry, context);
          return countThrough({ count: index.count, leaf: leafAt }, entry, context);
        },
        context,
      );
      (index.closedTasks ??= []).push(...closed);
      historyChanged.abort(new MemoryFatalError("Memory source changed during rewind"));
      historyChanged = new AbortController();
    });
  const applyExcludeRanges = (ranges: readonly ExcludeRangeSelection[], context: Context) =>
    exclusive(async () => {
      await load(context);
      const result = await excludeRanges(
        main,
        ranges,
        index.closedTasks,
        async (entry) => {
          await syncTo(entry, context);
          return countThrough({ count: index.count, leaf: leafAt }, entry, context);
        },
        context,
      );
      (index.closedTasks ??= []).push(...result.excluded);
      historyChanged.abort(new MemoryFatalError("Memory source changed during range exclusion"));
      historyChanged = new AbortController();
      return result;
    });
  return {
    extension: requests.extension,
    validateRequest: requests.validateRequest,
    rewind: applyRewind,
    excludeRanges: applyExcludeRanges,
    rewoundRanges: () => index.closedTasks?.map(({ after, through }) => ({ after, through })),
    async bind(
      open: Harness,
      root: Conversation,
      treeStorage: Storage,
      searchStorage?: MemorySearch,
    ) {
      searchIndex = searchStorage;
      storage = treeStorage;
      harness = open;
      main = root;
      rootSessionId = (await harness.snapshot(ProviderDoc, main.id, BACKGROUND_CONTEXT))!.sessionId;
      await load(BACKGROUND_CONTEXT);
      const bootstrap =
        (await main.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.id ?? 0;
      const active = await harness.snapshot(LiveDoc, main.id, BACKGROUND_CONTEXT);
      const input = active?.run?.inputs[0];
      const submission = input
        ? await (await harness.submission(input, BACKGROUND_CONTEXT))!.status(BACKGROUND_CONTEXT)
        : undefined;
      const cutoff = submission?.entry ? submission.entry - 1 : bootstrap;
      const start = (maximum: number) => {
        void writeExclusive(async () => {
          await exclusive(async () => {
            await syncTo(maximum, background.context);
            await indexSearch(background.context);
          });
          // Prepare durable nodes continuously; SessionMemory keeps the prompt's
          // prefix and native tail pinned until the normal atomic rollover.
          await settleNow(background.context);
        }).catch((error) => {
          if (!background.context.abortSignal?.aborted) report(error);
        });
      };
      unsubscribe = harness.observeCommits({
        advance: (publication) => {
          for (const change of publication.changes) {
            if (
              change.type !== "document" ||
              change.conversationId !== main.id ||
              !change.record.key
            )
              continue;
            if (
              change.record.kind === Leaves.definition.kind ||
              change.record.kind === Nodes.definition.kind
            ) {
              const name = `${change.record.kind}:${change.record.key}`;
              if (change.kind === "change")
                cache.set(name, structuredClone(change.value) as MemoryLeaf | { text: string });
              else cache.delete(name);
            }
          }
          const finished = publication.changes.filter(
            (change) =>
              change.type === "entry" &&
              change.value.conversationId === main.id &&
              change.value.model?.some(
                (message) =>
                  message.role === "assistant" &&
                  (message.stopReason === "stop" || message.stopReason === "length"),
              ),
          );
          if (finished.length) {
            const maximum = Math.max(
              ...finished.map((change) => (change as { value: EntryRecord }).value.id),
            );
            queueMicrotask(() => {
              start(maximum);
              void requests.archiveCompleted(maximum).catch((error) => {
                if (!background.context.abortSignal?.aborted) report(error);
              });
            });
          }
        },
        end: () => {},
      }).detach;
      unsubscribeClose = harness.subscribeClose(() => background.cancel());
      start(cutoff);
      if (config.rebuildRequested) {
        rebuilding = writeExclusive(rebuildAll)
          .finally(() => {
            rebuilding = undefined;
          })
          .catch(reportRebuild);
      }
    },
    browserOverview,
    browserNode,
    search,
    async repair(roots: Part[], generation: number, dryRun = false) {
      return writeExclusive(async () => {
        const context = withAbortSignal(historyChanged.signal, background.context);
        await exclusive(() => load(context));
        if (generation !== (index.generation ?? 0))
          throw new RangeError("Active memory generation changed");
        if (rebuilding) throw new Error("Cannot repair during a full rebuild");
        if (!roots.length) throw new RangeError("At least one repair root is required");
        const selected = new Map<string, Part>();
        for (const root of roots) {
          if (
            !Number.isSafeInteger(root.start) ||
            !Number.isSafeInteger(root.count) ||
            root.count < 1 ||
            Math.log2(root.count) % 1 !== 0 ||
            root.start < 0 ||
            root.start % root.count !== 0 ||
            root.start + root.count > index.viewCount
          )
            throw new RangeError(`Invalid repair root ${key(root)}`);
          await childText(root, context, generation);
          for (let count = root.count; count <= index.viewCount; count *= 2) {
            const part = { start: Math.floor(root.start / count) * count, count };
            if ((await nodeAt(part, context, generation)) !== undefined)
              selected.set(key(part), part);
          }
        }
        const parts = [...selected.values()].sort((a, b) => a.count - b.count || a.start - b.start);
        if (dryRun) return { generation, nodes: parts.map((part) => ({ ...part })) };
        // The writer queue serializes repairs and maintenance, not model requests.
        // Publish repaired nodes in a child generation; pinned runs keep the old tree.
        const staged = new Map<string, string>();
        const previous = new Map<string, string>();
        for (const part of parts) {
          previous.set(key(part), await childText(part, context, generation));
          const source = await nodeSource(
            part,
            context,
            (child) => staged.get(key(child)) ?? childText(child, context, generation),
          );
          staged.set(
            key(part),
            await compress(
              source.trim(),
              context,
              { ...part, generation, operation: "incremental" },
              true,
            ),
          );
        }
        const nextGeneration = await allocateGeneration(context);
        await exclusive(async () => {
          await main.commit(async (tx) => {
            const draft = await tx.doc(Index, main.id);
            if ((draft.generation ?? 0) !== generation)
              throw new Error("Memory generation changed during repair");
            for (const part of parts) {
              if ((await childText(part, context, generation)) !== previous.get(key(part)))
                throw new Error(`Memory node changed during repair: ${key(part)}`);
              await tx.doc(Nodes, main.id, storedKey(part, nextGeneration), {
                text: staged.get(key(part))!,
              });
            }
            await tx.doc(Generations, main.id, String(nextGeneration), {
              parent: generation,
              count: index.viewCount,
            });
            draft.generation = nextGeneration;
            (await tx.doc(Maintenance, main.id)).generation = nextGeneration;
          }, context);
          parents.set(nextGeneration, { parent: generation, count: index.viewCount });
          index.generation = nextGeneration;
          maintenance.generation = nextGeneration;
          await refreshOverview(context);
          await releaseTrackers(true);
        });
        return {
          generation: nextGeneration,
          nodes: parts.map((part) => ({ ...part, text: staged.get(key(part))! })),
        };
      });
    },
    async usage() {
      return {
        ...((await harness.snapshot(MemoryUsageDoc, main.id, BACKGROUND_CONTEXT)) ?? {
          incremental: emptyMemoryUsage(),
          rebuild: emptyMemoryUsage(),
          since: null,
        }),
        costBasis: "API-equivalent catalog estimate, not subscription spending",
        coverage:
          "Since instrumentation; provider-internal retries without returned usage are unknown",
      };
    },
    status() {
      const totalLeaves = index?.count ?? 0;
      const builtLeaves = index?.viewCount ?? 0;
      return {
        totalLeaves,
        builtLeaves,
        pending: Math.max(0, preparationTarget - builtLeaves),
        settled: maintenance?.settled ?? 0,
        cacheBytes: cache.bytes,
        cacheEntries: cache.size,
        error: lastError,
        ...(lastFallback ? { fallback: lastFallback } : {}),
        ...(rebuildProgress ? { rebuild: { ...rebuildProgress, error: rebuildError } } : {}),
      };
    },
    close: async () => {
      unsubscribe();
      unsubscribeClose();
      background.cancel();
      await requests.close();
      await rebuilding;
      await writer;
      await serial;
    },
    async rebuild() {
      rebuilding ??= writeExclusive(rebuildAll)
        .catch((error) => {
          reportRebuild(error);
          throw error;
        })
        .finally(() => {
          rebuilding = undefined;
        });
      return rebuilding;
    },
    sync,
    settle,
    prepare: async (context = BACKGROUND_CONTEXT) => {
      await sync(context);
      return settle(context);
    },
    zoom,
    date,
  };
}
