import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { expect, test } from "vite-plus/test";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import { assertLegacyCodemodeSettled } from "./legacy-codemode-readiness";

const legacyKind = '"batty.codemode-tool"';
const nativeKind = '"pi.tool"';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "batty-codemode-readiness-"));
  await mkdir(join(root, ".batty"));
  const db = await openDiffContentSqliteDatabase(join(root, ".batty", "runtime.sqlite"));
  await SqliteStorage.open(db);
  return {
    root,
    db,
    task: (id: number, kind: string, status: string) =>
      db.run("INSERT INTO tasks VALUES (?, 2, ?, ?, 0, 0, '{}')", id, kind, status),
    journal: (owner: number, retired: number | null) =>
      db.run(
        `INSERT INTO documents VALUES
        (20, '"batty.codemode-calls"', 0, '', 'task', ?, 1, ?, '{}')`,
        owner,
        retired,
      ),
    dispose: async () => {
      await db.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}

test.each(["pending", "running", "waiting", "sleeping", "completing"])(
  "blocks an upgrade before recovery of a legacy task in state %s",
  async (status) => {
    const f = await fixture();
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
  const f = await fixture();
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

test("permits settled legacy history and unrelated live native Codemode", async () => {
  const f = await fixture();
  try {
    await f.task(7, legacyKind, "terminal");
    await f.task(8, nativeKind, "terminal");
    await f.task(9, nativeKind, "running");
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
