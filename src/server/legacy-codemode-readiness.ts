import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stateDirPath } from "./options";

const legacyTask = JSON.stringify("batty.codemode-tool");
const legacyJournal = JSON.stringify("batty.codemode-calls");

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
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tasks'").get())
      return;

    const blocker =
      db
        .prepare(
          "SELECT id, conversation_id, status FROM tasks WHERE kind=? AND status<>'terminal' LIMIT 1",
        )
        .get(legacyTask) ??
      db
        .prepare(`SELECT t.id, t.conversation_id, t.status
          FROM documents d JOIN tasks t ON t.id=d.owner_id
          WHERE d.kind=? AND d.scope_kind='task' AND d.retired_at IS NULL
            AND t.status<>'terminal' LIMIT 1`)
        .get(legacyJournal);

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
