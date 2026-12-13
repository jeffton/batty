import { apply, type Op } from "@earendil-works/chord/delta";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { WorkerDoc } from "./orchestration-state";

export type CatalogScope = { isSubagent: boolean; isCron: boolean; parentId?: ConversationId };

function changesScope(op: Op) {
  if (op[0] === "r") return true;
  const field = op[1][0];
  return field === "isSubagent" || field === "isCron" || field === "parentId";
}

// Read the current base and its tail in one snapshot. Report patches can contain
// packed file diffs; none of those leaves participate in the ownership chain.
export async function readCatalogScope(db: SqliteDatabase, id: ConversationId) {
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
  let scope = JSON.parse(base.packed) as CatalogScope;
  for (const delta of tail)
    scope = apply(scope, (JSON.parse(delta.packed) as Op[]).filter(changesScope));
  const { isCron, isSubagent, parentId } = scope;
  return { isCron, isSubagent, parentId };
}
