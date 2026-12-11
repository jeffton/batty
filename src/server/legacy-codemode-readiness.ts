import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stateDirPath } from "./options";

export async function assertLegacyCodemodeSettled(battyDir: string) {
  const file = join(stateDirPath(battyDir), "runtime.sqlite");
  try {
    await stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    db.exec("BEGIN");
    if (
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='durable_schema'").get()
    )
      return;

    const schema = db.prepare("SELECT version FROM durable_schema").get();
    if (!schema) return;
    // Deploy preflight runs against the running release's schema, before Pi migrates it.
    const indexedKind = (kind: string) =>
      Number(schema.version) < 3 ? JSON.stringify(kind) : kind;
    const blocker =
      db
        .prepare(
          "SELECT id, conversation_id, status FROM tasks WHERE kind=? AND status<>'terminal' LIMIT 1",
        )
        .get(indexedKind("batty.codemode-tool")) ??
      db
        .prepare(`SELECT t.id, t.conversation_id, t.status
          FROM documents d JOIN tasks t ON t.id=d.owner_id
          WHERE d.kind=? AND d.scope_kind='task' AND d.retired_at IS NULL
            AND t.status<>'terminal' LIMIT 1`)
        .get(indexedKind("batty.codemode-calls")) ??
      // The adapter-era runner committed this memo before starting its VM.
      db
        .prepare(`SELECT id, conversation_id, status
          FROM tasks INDEXED BY tasks_by_status
          WHERE status IN ('pending', 'running', 'waiting', 'sleeping', 'completing') AND kind=?
            AND json_type(record, '$.memos."batty.codemode.initial-store"') IS NOT NULL LIMIT 1`)
        .get(indexedKind("pi.tool"));

    if (blocker)
      throw new Error(
        `Batty upgrade blocked: legacy Codemode task ${blocker.id} (${blocker.status}, session ${blocker.conversation_id}). ` +
          "Keep the previous release running to settle this work before upgrading; do not rerun its tool calls. " +
          "See docs/codemode-receipts.md for recovery.",
      );
  } finally {
    db.close();
  }
}
