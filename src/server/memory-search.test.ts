import { mkdtemp, rm } from "node:fs/promises";
import { storageRoot } from "./test-storage";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createMemory, type MemoryLeaf } from "./memory";
import { createMemorySearch } from "./memory-search";

const leaf = (text: string, kind: MemoryLeaf["kind"] = "user"): MemoryLeaf => ({
  text,
  kind,
  date: "2026-05-01T10:00:00.000Z",
  source: 42,
  ordinal: 0,
});

test("FTS backfill checkpoints survive reopen, filter noise/tools, preserve original IDs and bound common queries", async () => {
  const dir = await mkdtemp(join(storageRoot, "batty-search-"));
  let db = await openNodeSqliteDatabase(join(dir, "runtime.sqlite"));
  try {
    let search = await createMemorySearch(db);
    await search.append(1, 0, [
      leaf("Malin pension compensation"),
      leaf("NO_REPLY", "talk"),
      leaf("pension tool diagnostic", "echo"),
      leaf("Runtime subagent: [subagent 123 result] NO_REPLY", "note"),
      leaf("Runtime cron: [cron 124 result] pension report", "note"),
    ]);
    expect(await search.cursor(1)).toBe(5);
    expect((await search.search(1, { query: "pension" })).map((x) => x.id)).toEqual([0, 4]);
    expect(
      (await search.search(1, { query: "pension", includeTools: true })).map((x) => x.id),
    ).toEqual([2, 0, 4]);
    expect(await search.search(1, { query: "NO_REPLY", includeTools: true })).toEqual([]);
    await search.append(2, 0, [leaf("pension other workspace")]);
    expect(await search.search(1, { query: "pension" })).toHaveLength(2);
    await db.close();
    db = await openNodeSqliteDatabase(join(dir, "runtime.sqlite"));
    search = await createMemorySearch(db);
    expect(await search.cursor(1)).toBe(5);
    await expect(search.append(1, 0, [leaf("duplicate")])).rejects.toThrow("checkpoint");
    for (let start = 5; start < 10005; start += 128)
      await search.append(
        1,
        start,
        Array.from({ length: Math.min(128, 10005 - start) }, () =>
          leaf("common history " + "x".repeat(2000)),
        ),
      );
    const started = performance.now();
    const result = await search.search(1, { query: "common", limit: 20 });
    expect(result).toHaveLength(20);
    expect(result[0]!.id).toBe(10004);
    expect(result.every((x) => x.snippet.length <= 800)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await search.search(1, { query: "compensation Malin" })).toMatchObject([
      { id: 0, kind: "user", date: leaf("").date },
    ]);
    await expect(search.search(1, { query: "x".repeat(257) })).rejects.toThrow("256");
    await expect(search.search(1, { query: "a", limit: 21 })).rejects.toThrow("1–20");
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy FTS backfill preserves recall across gaps, cutoffs and conversations", async () => {
  const db = await openNodeSqliteDatabase(":memory:");
  try {
    let search = await createMemorySearch(db);
    await search.append(1, 0, [
      leaf("Evergreen original detail"),
      leaf("NO_REPLY", "talk"),
      leaf("Evergreen tool secret", "echo"),
      leaf(" "),
    ]);
    await search.append(2, 0, [leaf("Evergreen other conversation")]);
    await search.append(1, 4, [
      leaf("Evergreen visible note", "note"),
      leaf("Evergreen older answer", "talk"),
      leaf("NO_REPLY", "talk"),
      leaf("Evergreen at cutoff"),
    ]);
    const recall = (before: number) => search.recall(1, "evergreen", [], before, new Set([4]));
    const original = await recall(23);
    expect(original.terms).toEqual(["evergreen"]);
    expect(original.text.match(/^\d+\+1\|/gm)).toEqual(["5+1|", "0+1|"]);
    expect(original.text).toContain("Evergreen older answer");
    expect(original.text).toContain("Evergreen original detail");
    expect((await search.search(1, { query: "original" }))[0]).toEqual({
      id: 0,
      date: leaf("").date,
      kind: "user",
      snippet: "Evergreen [original] detail",
    });

    await db.exec("DROP TABLE batty_memory_recall_docs");
    search = await createMemorySearch(db);
    expect(await recall(23)).toEqual(original);
    await search.append(1, 8, [leaf("Evergreen new original")]);
    search = await createMemorySearch(db);
    expect(await recall(23)).toEqual(original);
    expect((await recall(25)).text.match(/^\d+\+1\|/gm)).toEqual(["8+1|", "7+1|", "5+1|", "0+1|"]);
    expect((await search.recall(2, "evergreen", [], 20, new Set())).text).toContain(
      "Evergreen other conversation",
    );
    const ordinals = await db.all<{ original_id: number; ordinal: number }>(
      `SELECT original_id, ordinal FROM batty_memory_recall_docs
       WHERE conversation = 1 ORDER BY original_id`,
    );
    expect(ordinals.map(({ original_id, ordinal }) => [original_id, ordinal])).toEqual([
      [0, 1],
      [4, 2],
      [5, 3],
      [7, 4],
      [8, 5],
    ]);
  } finally {
    await db.close();
  }
});

test("search and recall fold composed and decomposed Latin accents in mixed-script history", async () => {
  const db = await openNodeSqliteDatabase(":memory:");
  try {
    const search = await createMemorySearch(db);
    await search.append(1, 0, [
      leaf("Ångström cafe\u0301 ελληνικά"),
      leaf("한국어 ANGSTROM cafeteria"),
      leaf("Café unrelated report"),
    ]);
    expect(
      (await search.search(1, { query: "a\u030angstro\u0308m CAFÉ ελληνικά" })).map(({ id }) => id),
    ).toEqual([0]);
    const recalled = await search.recall(1, "ANGSTROM CAFE ελληνικά", [], 20, new Set());
    expect(recalled.text.match(/^\d+\+1\|/gm)?.[0]).toBe("0+1|");
  } finally {
    await db.close();
  }
});

test("memory lifecycle indexes original history and exposes search to workers in every workspace", async () => {
  const dir = await mkdtemp(join(storageRoot, "batty-search-runtime-"));
  const db = await openNodeSqliteDatabase(join(dir, "runtime.sqlite"));
  const storage = await SqliteStorage.open(db);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const memory = createMemory(
    {
      nodeBytes: 32,
      compress: async () => "user: topic omitted",
    },
    models,
  );
  const registry = createRegistry();
  registry.install(memory.extension);
  const harness = await Harness.open(storage, { models, registry }, context);
  const main = await harness.root(context, {
    agent: { model: { provider: "faux", modelId: "faux-1" } },
  });
  try {
    await main.commit(
      (tx) =>
        tx.appendEntry(main.id, {
          kind: "pi.user",
          model: [
            {
              role: "user",
              content: "Forgotten Barcelona pension conversation with original detail",
              timestamp: 1000,
            },
          ],
        }),
      context,
    );
    await memory.bind(harness, main, storage, await createMemorySearch(db));
    await memory.prepare();
    const found = await memory.search({ query: "Barcelona pension" });
    expect(found).toMatchObject([{ id: 0, kind: "user", date: "1970-01-01T00:00:01.000Z" }]);
    expect(await memory.zoom(found[0]!.id, 1)).toContain("original detail");
    await main.commit(
      (tx) =>
        tx.appendEntry(main.id, {
          kind: "pi.user",
          model: [{ role: "user", content: "New pension decision", timestamp: 2000 }],
        }),
      context,
    );
    expect((await memory.search({ query: "pension" })).map((x) => x.id)).toEqual([1, 0]);
    const tool = memory.extension.tools!.find((x) => x.name === "memory_search")!;
    const api = (id: typeof main.id, workspaceId: string) =>
      ({ conversationId: id, snapshot: async () => ({ workspaceId }) }) as unknown as Parameters<
        typeof tool.execute
      >[1];
    const child = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const result = await tool.execute({ query: "pension" }, api(child.id, "other"), context);
    for (const workspaceId of ["roy", "assistant--configured"]) {
      expect(
        (await tool.execute({ query: "pension" }, api(child.id, workspaceId), context)).output,
      ).toEqual(result.output);
    }
    expect(
      (await tool.execute({ query: "pension" }, api(main.id, "other"), context)).output,
    ).toEqual(result.output);
    expect(result.output).toMatchObject([
      { type: "text", text: expect.stringContaining("New [pension] decision") },
    ]);
  } finally {
    await memory.close();
    await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});
