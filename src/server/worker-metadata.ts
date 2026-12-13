import { apply, type Op } from "@earendil-works/chord/delta";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { WorkerDoc, type WorkerMetadata } from "./orchestration-state";

// Session roles and join state live beside the latest report. Replay only their
// branches: operations within packed file patches require the original bodies.
export async function readWorkerMetadata(db: SqliteDatabase, id: ConversationId) {
  const rows = await db.all<{ version: number; packed: string }>(
    `WITH worker AS (
       SELECT id FROM documents
       WHERE kind = ? AND scope_kind = 'conversation' AND owner_id = ?
         AND family = 0 AND key_value = '' AND retired_at IS NULL
       ORDER BY created_at DESC LIMIT 1
     )
     SELECT r.version, r.content AS packed
     FROM worker w JOIN document_revisions r ON r.document_id = w.id
     WHERE r.seq >= (
       SELECT max(seq) FROM document_revisions WHERE document_id = w.id AND kind = 'base'
     )
     ORDER BY r.seq`,
    WorkerDoc.definition.kind,
    id,
  );
  const [base, ...tail] = rows;
  if (!base) return undefined;
  if (rows.some((row) => row.version !== WorkerDoc.definition.version))
    throw new Error(`Unexpected worker document version for conversation ${id}`);
  let value = JSON.parse(base.packed) as WorkerMetadata & { latestReport?: unknown };
  for (const delta of tail) {
    const ops = JSON.parse(delta.packed) as Op[];
    value = apply(
      value,
      ops.filter((op) => op[0] === "r" || op[1][0] !== "latestReport"),
    );
  }
  delete value.latestReport;
  return value;
}
