import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vite-plus/test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { messageDiffs } from "./agent-turn-file-changes";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import { createHistoryIndex } from "./history-index";

test("parallel mutation results form a diff in mutation order, not tool result order", async () => {
  const mutation = (order: number, before: string, after: string) =>
    ({
      model: [
        {
          role: "toolResult",
          details: {
            battyFileChanges: [
              { order, before: before + "\n", after: after + "\n", path: "main.ts" },
            ],
          },
        },
      ],
    }) as unknown as EntryRecord;
  const result = await messageDiffs([
    mutation(20, "middle", "last"),
    mutation(10, "first", "middle"),
  ]);
  expect(result).toHaveLength(1);
  expect(result[0]!.patch).toContain("-first\n+last");
  expect(result[0]!.patch).not.toContain("middle");
});

test("a full rewrite yields to the server and can be cancelled during patch generation", async () => {
  const csv = (tag: string) => Array.from({ length: 1_000 }, (_, i) => `${tag},${i}\n`).join("");
  const change = { path: "data.csv", before: csv("old"), after: csv("new") };
  const entry = {
    model: [{ role: "toolResult", details: { battyFileChanges: [change] } }],
  } as unknown as EntryRecord;
  const controller = new AbortController();
  const result = messageDiffs([entry], controller.signal);
  await setImmediate();
  controller.abort(new Error("cancel turn"));
  await expect(result).rejects.toThrow("cancel turn");

  const [file] = await messageDiffs([entry]);
  expect(file?.patch).toContain("-old,999\n+new,0\n");
  expect(file?.patch.endsWith("+new,999\n")).toBe(true);
});

test("out-of-order report snapshots share one sparse, paged pass per assignment", async () => {
  const db = await openDiffContentSqliteDatabase(":memory:");
  const storage = await SqliteStorage.open(db);
  try {
    db.enableDiffContentWrites();
    const index = await createHistoryIndex(db);
    const text = (value: string) => value.repeat(200) + "\n";
    const edit = (before: string, after: string) => ({
      role: "toolResult",
      details: {
        battyFileChanges: [{ path: "file.ts", before: text(before), after: text(after) }],
      },
    });
    const answer = { role: "assistant", stopReason: "toolUse", content: [] };
    await db.transaction(async (tx) => {
      const insert = (id: number, message: object, childId = 7) =>
        tx.run(
          "INSERT INTO entries VALUES (?,?,NULL,1,?)",
          id,
          childId,
          JSON.stringify({ id, conversationId: childId, model: [message] }),
        );
      await insert(10, edit("a", "b"));
      for (let i = 11; i < 420; i++) {
        await insert(
          i,
          i % 2
            ? { ...answer, content: [{ type: "toolCall" }] }
            : { role: "toolResult", content: [{ type: "text", text: "unrelated".repeat(500) }] },
        );
      }
      await insert(420, edit("b", "c"));
      await insert(421, edit("x", "y"), 9);
      await insert(422, answer);
      await insert(423, edit("c", "d"));
    });
    const read = vi.spyOn(db, "all");
    const report = (maxEntryId: number, minEntryId = 10) => ({
      messageId: String(maxEntryId),
      childId: 7,
      minEntryId,
      maxEntryId,
    });
    const snapshots = await index.reportFileChanges([
      report(421),
      report(419),
      report(400),
      report(422),
      report(423),
      report(424, 424),
    ]);
    const patch = (id: string) => snapshots.get(id)?.[0]?.patch;
    expect(patch("400")).toEqual(patch("419"));
    expect(patch("419")).toContain("-" + text("a") + "+" + text("b"));
    expect(patch("421")).toContain("-" + text("a") + "+" + text("c"));
    expect(patch("422")).toBeUndefined();
    expect(patch("423")).toContain("-" + text("c") + "+" + text("d"));
    expect(patch("424")).toBeUndefined();
    const retained = (await Promise.all(read.mock.results.map(({ value }) => value))).flat();
    const hydratedIds = (rows: object[]) =>
      rows.flatMap((row) => ("record" in row ? [JSON.parse(row.record as string).id] : []));
    expect(hydratedIds(retained)).toEqual([10, 420, 423]);
    expect(JSON.stringify(retained)).not.toContain("unrelated");
    expect(retained.filter((row) => "candidate" in row)).toHaveLength(413);

    read.mockClear();
    const latest = await index.reportFileChanges([report(423)]);
    expect(latest.get("423")).toEqual(snapshots.get("423"));
    const recent = (await Promise.all(read.mock.results.map(({ value }) => value))).flat();
    expect(hydratedIds(recent)).toEqual([423]);
    expect(recent.length).toBeLessThan(413);
  } finally {
    await storage.close(context);
  }
});
