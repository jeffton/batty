import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { Draft } from "./drafts";

export type DraftWrite =
  | { kind: "publish"; draft: Draft; staging: string }
  | { kind: "delete"; id: string };

function publish(db: DatabaseSync, draft: Draft, staging: string) {
  const inserted = db
    .prepare("INSERT INTO drafts (id, metadata) VALUES (?, ?) ON CONFLICT(id) DO NOTHING")
    .run(draft.id, JSON.stringify(draft));
  if (!inserted.changes) return;
  const insertChunk = db.prepare("INSERT INTO draft_chunks VALUES (?, ?, ?, ?)");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  for (let i = 0; i < draft.files.length; i++) {
    const file = openSync(path.join(staging, String(i)), "r");
    try {
      for (let j = 0; ; j++) {
        const bytes = readSync(file, buffer);
        if (!bytes) break;
        insertChunk.run(draft.id, i, j, buffer.subarray(0, bytes));
      }
    } finally {
      closeSync(file);
    }
  }
}

function write(databasePath: string, operation: DraftWrite) {
  using db = new DatabaseSync(databasePath);
  db.exec("PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; BEGIN IMMEDIATE");
  if (operation.kind === "publish") {
    publish(db, operation.draft, operation.staging);
  } else {
    db.prepare(
      "INSERT INTO drafts (id, metadata) VALUES (?, NULL) ON CONFLICT(id) DO UPDATE SET metadata = NULL",
    ).run(operation.id);
    db.prepare("DELETE FROM draft_chunks WHERE id = ?").run(operation.id);
  }
  db.exec("COMMIT");
}

write(workerData.databasePath, workerData.operation);
parentPort!.postMessage(null);
