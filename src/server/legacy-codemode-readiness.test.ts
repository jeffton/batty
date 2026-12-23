import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { storageRoot } from "./test-storage";
import { join } from "node:path";
import { awaitWithContext, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Type } from "typebox";
import { describe, expect, test } from "vite-plus/test";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import { assertLegacyCodemodeSettled } from "./legacy-codemode-readiness";

const legacyKind = "batty.codemode-tool";
const nativeKind = "pi.tool";

async function fixture(schema: 2 | 3) {
  const root = await mkdtemp(join(storageRoot, "batty-codemode-readiness-"));
  await mkdir(join(root, ".batty"));
  const db = await openDiffContentSqliteDatabase(join(root, ".batty", "runtime.sqlite"));
  await SqliteStorage.open(db);
  await db.run("UPDATE durable_schema SET version=?", schema);
  const indexedKind = (kind: string) => (schema === 2 ? JSON.stringify(kind) : kind);
  return {
    root,
    db,
    task: (id: number, kind: string, status: string, record = {}) =>
      db.run(
        "INSERT INTO tasks VALUES (?, 2, ?, ?, 0, 0, ?)",
        id,
        indexedKind(kind),
        status,
        JSON.stringify(record),
      ),
    journal: (owner: number, retired: number | null) =>
      db.run(
        `INSERT INTO documents VALUES
        (20, ?, 0, ?, 'task', ?, 1, ?, '{}')`,
        indexedKind("batty.codemode-calls"),
        indexedKind(""),
        owner,
        retired,
      ),
    dispose: async () => {
      await db.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}

test("blocks a memo committed by the SDK before any nested call starts", async () => {
  const root = await mkdtemp(join(storageRoot, "batty-codemode-readiness-"));
  try {
    await mkdir(join(root, ".batty"));
    const ctx = BACKGROUND_CONTEXT;
    const faux = fauxProvider({ tokensPerSecond: 100_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    const started = Promise.withResolvers<number>();
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "legacy-codemode-test",
        tools: [
          defineTool({
            name: "codemode",
            description: "Adapter-era codemode",
            parameters: Type.Object({}),
            replay: "safe",
            execute: async (_, api, context) => {
              await api.memo("batty.codemode.initial-store", {}, context);
              started.resolve(Number(api.taskId));
              await awaitWithContext(new Promise<void>(() => {}), context);
              return {};
            },
          }),
        ],
      }),
    );
    const storage = await openNodeSqliteStorage(join(root, ".batty", "runtime.sqlite"));
    const harness = await Harness.open(storage, { models, registry }, ctx);
    try {
      const main = await harness.root(ctx, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", {})], { stopReason: "toolUse" }),
      ]);
      await main.submit({ type: "input", content: "Start codemode" }, ctx);
      harness.resume();
      const taskId = await started.promise;
      await expect(assertLegacyCodemodeSettled(root)).rejects.toThrow(
        `legacy Codemode task ${taskId} (running, session ${main.id})`,
      );
    } finally {
      await harness.close(ctx);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

describe.each([2, 3] as const)("SQLite schema %i", (schema) => {
  test.each(["pending", "running", "waiting", "sleeping", "completing"])(
    "blocks an upgrade before recovery of a legacy task in state %s",
    async (status) => {
      const f = await fixture(schema);
      try {
        await f.task(7, legacyKind, status);
        const before = await f.db.get("SELECT * FROM tasks WHERE id=7");
        await expect(assertLegacyCodemodeSettled(f.root)).rejects.toThrow(
          `legacy Codemode task 7 (${status}, session 2)`,
        );
        expect(await f.db.get("SELECT * FROM tasks WHERE id=7")).toEqual(before);
      } finally {
        await f.dispose();
      }
    },
  );

  test("protects a terminal legacy receipt while its caller can replay", async () => {
    const f = await fixture(schema);
    try {
      await f.task(7, legacyKind, "terminal");
      await f.task(8, nativeKind, "waiting");
      await f.journal(8, null);
      const before = await f.db.all("SELECT * FROM tasks ORDER BY id");
      await expect(assertLegacyCodemodeSettled(f.root)).rejects.toThrow(
        "legacy Codemode task 8 (waiting, session 2)",
      );
      expect(await f.db.all("SELECT * FROM tasks ORDER BY id")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  test("blocks an adapter-era script whose old runner has started", async () => {
    const f = await fixture(schema);
    try {
      await f.task(7, nativeKind, "running", {
        memos: { "batty.codemode.initial-store": {} },
      });
      const before = await f.db.get("SELECT * FROM tasks WHERE id=7");
      await expect(assertLegacyCodemodeSettled(f.root)).rejects.toThrow(
        "legacy Codemode task 7 (running, session 2)",
      );
      expect(await f.db.get("SELECT * FROM tasks WHERE id=7")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  test("permits settled legacy history and unrelated live native Codemode", async () => {
    const f = await fixture(schema);
    try {
      await f.task(7, legacyKind, "terminal");
      await f.task(8, nativeKind, "terminal", {
        memos: { "batty.codemode.initial-store": {} },
      });
      await f.task(9, nativeKind, "running", {
        memos: { "pi.tool.madeNestedCalls": true },
      });
      await f.journal(8, 2);
      const tasks = await f.db.all("SELECT * FROM tasks ORDER BY id");
      const docs = await f.db.all("SELECT * FROM documents");
      await assertLegacyCodemodeSettled(f.root);
      expect(await f.db.all("SELECT * FROM tasks ORDER BY id")).toEqual(tasks);
      expect(await f.db.all("SELECT * FROM documents")).toEqual(docs);
    } finally {
      await f.dispose();
    }
  });
});
