import { mkdtemp, rm } from "node:fs/promises";
import { storageRoot } from "./test-storage";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, type Conversation } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import { MemoryIndexDoc, WorkerMemory } from "./memory-documents";
import { snapshotView, workerMemoryView } from "./memory-snapshot";
import { WorkerDoc } from "./orchestration";
import { migrateWorkerMemory } from "./worker-memory-migration";

async function fixture() {
  const dir = await mkdtemp(join(storageRoot, "batty-worker-migration-"));
  return {
    cleanup: () => rm(dir, { recursive: true, force: true }),
    async open() {
      const database = await openDiffContentSqliteDatabase(join(dir, "runtime.sqlite"));
      const storage = await SqliteStorage.open(database);
      database.enableDiffContentWrites();
      const harness = await Harness.open(
        storage,
        { models: createModels(), registry: createRegistry() },
        context,
      );
      const main = await harness.root(context);
      const worker = () =>
        harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      const read = async (id: Conversation["id"]) => {
        const record = await storage.findDocument(
          {
            kind: WorkerMemory.definition.kind,
            scope: { kind: "conversation", conversationId: id },
          },
          "current",
          context,
        );
        return record ? storage.document(record.id, "current", context) : undefined;
      };
      return {
        database,
        storage,
        harness,
        main,
        worker,
        read,
        migrate: () => migrateWorkerMemory(harness, storage, main.id, context),
        close: () => harness.close(context),
      };
    },
  };
}

const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;

test("update migrates unvisited worker packets in place without rewriting originals or assignments", async () => {
  const f = await fixture();
  let db = await f.open();
  try {
    await db.main.commit(async (tx) => {
      (await tx.doc(MemoryIndexDoc, db.main.id)).generation = 3;
      await tx.appendEntry(db.main.id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: [{ type: "text", text: "original text with image" }, image],
            timestamp: 1,
          },
        ],
      });
    }, context);

    const legacy = await db.worker();
    const tail = await db.worker();
    const old = await db.worker();
    const ready = await db.worker();
    const untouched = await db.worker();
    const snapshot = { generation: 1, count: 6, prepared: 4 };
    const tree = "<chat>\n0+2|summary mentions </chat> literally\n2+2|saved text\n</chat>";
    const obsolete = snapshotView(
      `${tree}\n<unprepared-main-memory>\npending originals\n</unprepared-main-memory>`,
      snapshot,
    );
    await legacy.commit(async (tx) => {
      (await tx.doc(WorkerDoc, legacy.id)).workspaceId = "isolated";
      Object.assign(await tx.doc(WorkerMemory, legacy.id), {
        view: obsolete,
        attachments: [image],
      });
      await tx.appendEntry(legacy.id, {
        kind: "pi.user",
        model: [{ role: "user", content: "worker's exact assigned input", timestamp: 2 }],
      });
    }, context);
    const tailPayload = JSON.stringify([
      { role: "user", content: "old native tail", timestamp: 3 },
    ]);
    await tail.commit(async (tx) => {
      Object.assign(await tx.doc(WorkerMemory, tail.id), {
        view: snapshotView(tree, snapshot),
        snapshot,
        tail: tailPayload,
      });
    }, context);
    await old.commit(async (tx) => {
      (await tx.doc(WorkerMemory, old.id)).view = tree;
    }, context);
    const latest = workerMemoryView(tree, snapshot);
    await ready.commit(async (tx) => {
      Object.assign(await tx.doc(WorkerMemory, ready.id), {
        view: latest,
        snapshot,
        attachments: [],
      });
    }, context);
    const readyBefore = await db.read(ready.id);
    const legacyBefore = (await db.read(legacy.id))!;
    const tailBefore = (await db.read(tail.id))!;
    const revisions = (id: number) =>
      db.database.all(
        "SELECT seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq",
        id,
      );
    const legacyRevisions = await revisions(legacyBefore.record.id);
    const tailRevisions = await revisions(tailBefore.record.id);
    const assignment = await db.harness.snapshot(WorkerDoc, legacy.id, context);
    const mainEntries = await db.main.entries({}, 100, undefined, context);
    const workerEntries = await legacy.entries({}, 100, undefined, context);

    await db.close();
    db = await f.open();
    await db.migrate();

    expect(await db.read(legacy.id)).toMatchObject({
      record: legacyBefore.record,
      value: { view: latest, snapshot },
    });
    expect((await db.read(legacy.id))?.value).not.toHaveProperty("attachments");
    expect((await db.read(tail.id))?.value).toEqual({ view: latest, snapshot });
    expect((await revisions(legacyBefore.record.id)).slice(0, -1)).toEqual(legacyRevisions);
    expect((await revisions(tailBefore.record.id)).slice(0, -1)).toEqual(tailRevisions);
    expect((await db.read(old.id))?.value).toEqual({
      view: snapshotView(tree, { generation: 3, count: 4, prepared: 4 }),
      snapshot: { generation: 3, count: 4, prepared: 4 },
    });
    expect(await db.read(ready.id)).toEqual(readyBefore);
    expect(await db.read(untouched.id)).toBeUndefined();
    expect(await db.harness.snapshot(WorkerDoc, legacy.id, context)).toEqual(assignment);
    expect(await db.main.entries({}, 100, undefined, context)).toEqual(mainEntries);
    expect(
      await (await db.harness.conversation(legacy.id, context))!.entries(
        {},
        100,
        undefined,
        context,
      ),
    ).toEqual(workerEntries);
  } finally {
    await db.close();
    await f.cleanup();
  }
});

test("an interrupted update resumes after the last committed page and never scans a completed installation", async () => {
  const f = await fixture();
  let db = await f.open();
  try {
    const first = await db.worker();
    await db.harness.commit(async (tx) => {
      for (let i = 0; i < 100; i++)
        await tx.createConversation({ ownership: { kind: "ownerless" } });
    }, context);
    const middle = await db.worker();
    const last = await db.worker();
    const tree = "<chat>\n0+1|pre-snapshot history\n</chat>";
    for (const worker of [first, middle, last])
      await worker.commit(async (tx) => {
        (await tx.doc(WorkerMemory, worker.id)).view = tree;
      }, context);
    const lastRecord = (await db.read(last.id))!.record;
    const read = db.storage.document.bind(db.storage);
    const readsBeforeRestart = vi
      .spyOn(db.storage, "document")
      .mockImplementation((id, at, ctx) =>
        id === lastRecord.id ? Promise.reject(new Error("interrupted startup")) : read(id, at, ctx),
      );
    await expect(db.migrate()).rejects.toThrow(
      `Cannot migrate worker memory document ${lastRecord.id}`,
    );
    readsBeforeRestart.mockRestore();
    const migratedFirst = await db.read(first.id);
    const migratedMiddle = await db.read(middle.id);
    expect(migratedFirst?.value.snapshot).toMatchObject({ count: 1 });
    expect(migratedMiddle?.value.snapshot).toMatchObject({ count: 1 });
    expect((await db.read(last.id))?.value).not.toHaveProperty("snapshot");
    // A previous release may run and repair the main tree between update attempts.
    await db.main.commit(async (tx) => {
      (await tx.doc(MemoryIndexDoc, db.main.id)).generation = 3;
    }, context);

    await db.close();
    db = await f.open();
    const reads = vi.spyOn(db.storage, "scanConversations");
    await db.migrate();
    expect(reads.mock.calls[0]![2]).toBeDefined();
    expect(await db.read(first.id)).toEqual(migratedFirst);
    expect(await db.read(middle.id)).toEqual(migratedMiddle);
    const migratedLast = await db.read(last.id);
    expect(migratedLast?.value.snapshot).toMatchObject({ generation: 0, count: 1 });

    await db.close();
    db = await f.open();
    const completedReads = vi.spyOn(db.storage, "scanConversations");
    await db.migrate();
    expect(completedReads).not.toHaveBeenCalled();
    expect(await db.read(last.id)).toEqual(migratedLast);
  } finally {
    await db.close();
    await f.cleanup();
  }
});
