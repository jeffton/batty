import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { BATTY_MONITOR_ENTRY_KIND } from "./agent-monitor";
import { DeliveryRecord, progressReportKey } from "./orchestration-history";
import { readWorkerMetadata } from "./worker-metadata";
import { readReportFileChanges, type ReportRange } from "./report-file-changes";

interface TransferReceipt {
  entry: number;
  requestId: string;
  callerId: number | null;
  taskKind: string | null;
  workerId: string | null;
  childId: number | null;
  runId: string | null;
  previous: number | null;
  action: string | null;
  grantId: string | null;
  peerOrigin: string | null;
}

// SQLite-specific read model. Triggers update in the same durable commit as the
// archive, so a crash cannot lose counts or require a full startup replay.
const visibleCount = `CASE WHEN json_array_length(json_extract(record, '$.model')) > 0 THEN
  (SELECT count(*) FROM json_each(json_extract(record, '$.model'))
    WHERE json_extract(value, '$.role') != 'system'
      AND json_extract(value, '$.display') IS NOT 0)
  WHEN json_type(record, '$.data.text') = 'text'
    OR (json_extract(record, '$.data.original.type') = 'custom_message'
      AND json_extract(record, '$.data.original.display') IS NOT 0) THEN 1 ELSE 0 END`;

export async function createHistoryIndex(db: SqliteDatabase) {
  await db.transaction(async (tx) => {
    const installed = await tx.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'batty_message_counts'",
    );
    if (!installed) {
      await tx.exec(`CREATE TABLE batty_entry_visibility (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, visible_count INTEGER NOT NULL) STRICT;
        INSERT INTO batty_entry_visibility SELECT id, conversation_id, ${visibleCount} FROM entries;
        CREATE INDEX batty_visible_history ON batty_entry_visibility (conversation_id, id DESC) WHERE visible_count > 0;
        CREATE TABLE batty_message_counts (conversation_id INTEGER PRIMARY KEY, count INTEGER NOT NULL) STRICT;
        INSERT INTO batty_message_counts SELECT conversation_id, sum(visible_count) FROM batty_entry_visibility GROUP BY conversation_id;
        CREATE TRIGGER batty_count_entry AFTER INSERT ON entries BEGIN
          INSERT INTO batty_entry_visibility SELECT id, conversation_id, ${visibleCount} FROM entries WHERE id = new.id;
          INSERT INTO batty_message_counts SELECT conversation_id, visible_count FROM batty_entry_visibility WHERE id = new.id
          ON CONFLICT(conversation_id) DO UPDATE SET count = count + excluded.count;
        END;`);
    }
    await tx.exec(
      "CREATE INDEX IF NOT EXISTS batty_submissions_by_entry ON submissions(conversation_id, json_extract(record, '$.entry'))",
    );
    await tx.exec(
      "CREATE INDEX IF NOT EXISTS batty_submissions_by_answer ON submissions(conversation_id, json_extract(record, '$.answer'))",
    );
    await tx.exec(
      "CREATE INDEX IF NOT EXISTS batty_monitor_entries ON entries(conversation_id, id) WHERE json_extract(record, '$.kind') = 'batty.monitor'",
    );
  });
  return {
    async contextUsage(
      conversationId: number,
      model?: { provider: string; id: string; contextWindow?: number },
    ) {
      const unknown = { contextTokens: null, contextPercent: null };
      if (!model) return unknown;
      const external = model.contextWindow === undefined;
      const assistant = (alias: string) => `json_extract(${alias}.value, '$.role') = 'assistant'
        AND NOT (json_extract(${alias}.value, '$.stopReason') IS 'toolUse'
          AND json_extract(${alias}.value, '$.provider') IS ?2
          AND json_extract(${alias}.value, '$.model') IS ?3
          AND json_extract(${alias}.value, '$.externalContextUsage') IS NULL)`;
      const row = await db.get<{
        provider: string;
        model: string;
        stopReason: string;
        usage: string | null;
        externalContext: string | null;
      }>(
        `SELECT json_extract(message.value, '$.provider') AS provider,
          json_extract(message.value, '$.model') AS model,
          json_extract(message.value, '$.stopReason') AS stopReason,
          json_extract(message.value, '$.usage') AS usage,
          json_extract(message.value, '$.externalContextUsage') AS externalContext
         FROM (SELECT json_extract(e.record, '$.model') AS messages FROM entries e
           WHERE e.conversation_id = ?1 AND EXISTS (
             SELECT 1 FROM json_each(json_extract(e.record, '$.model')) candidate
             WHERE ${assistant("candidate")})
           ORDER BY e.id DESC LIMIT 1) latest, json_each(latest.messages) message
         WHERE ${assistant("message")}
         ORDER BY CAST(message.key AS INTEGER) DESC LIMIT 1`,
        conversationId,
        external ? model.provider : null,
        external ? model.id : null,
      );
      if (
        !row?.usage ||
        row.provider !== model.provider ||
        row.model !== model.id ||
        ["error", "aborted", "deferred"].includes(row.stopReason)
      )
        return unknown;
      if (model.contextWindow === undefined) {
        if (!row.externalContext) return unknown;
        const { used, size } = JSON.parse(row.externalContext) as { used: number; size: number };
        if (!(size > 0)) return unknown;
        return { contextWindow: size, contextTokens: used, contextPercent: (used / size) * 100 };
      }
      const usage = JSON.parse(row.usage) as {
        input: number;
        cacheRead: number;
        cacheWrite: number;
      };
      const tokens = usage.input + usage.cacheRead + usage.cacheWrite;
      if (!(tokens > 0) || !(model.contextWindow > 0)) return unknown;
      return { contextTokens: tokens, contextPercent: (tokens / model.contextWindow) * 100 };
    },
    async entries(
      conversationId: number,
      before: string | undefined,
      limit: number,
      after?: string,
      maximum?: number,
    ) {
      const target = Math.min(limit, 500);
      const conditions = ["v.conversation_id = ?", "v.visible_count > 0"];
      const params: number[] = [conversationId];
      if (before !== undefined) {
        conditions.push("v.id < ?");
        params.push(Number(before.split(":")[0]));
      }
      if (after !== undefined) {
        conditions.push("v.id > ?");
        params.push(Number(after.split(":")[0]));
      }
      if (maximum !== undefined) {
        conditions.push("v.id <= ?");
        params.push(maximum);
      }
      const rows = await db.all<{ record: string }>(
        `SELECT e.record FROM batty_entry_visibility v JOIN entries e ON e.id = v.id WHERE ${conditions.join(" AND ")} ORDER BY v.id DESC LIMIT ?`,
        ...params,
        target + 1,
      );
      const entries = rows.slice(0, target).map((row) => JSON.parse(row.record) as EntryRecord);
      return {
        entries: entries.reverse(),
        hasMoreMessages: rows.length > target,
        nextBefore: entries[0] === undefined ? undefined : String(entries[0].id),
      };
    },
    async monitorExclusions(conversationId: number) {
      const rows = await db.all<{ monitor: string | null }>(
        "SELECT json_extract(record, '$.data.monitor') AS monitor FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = ?",
        conversationId,
        BATTY_MONITOR_ENTRY_KIND,
      );
      const entryIds = new Set<number>();
      const toolCallIds = new Set<string>();
      for (const row of rows) {
        if (!row.monitor) continue;
        const monitor = JSON.parse(row.monitor) as {
          rejectedEntryIds?: number[];
          rejectedToolCallIds?: string[];
        };
        for (const id of monitor.rejectedEntryIds ?? []) entryIds.add(id);
        for (const callId of monitor.rejectedToolCallIds ?? []) toolCallIds.add(callId);
      }
      return { entryIds, toolCallIds };
    },
    workerMetadata: (id: ConversationId) => readWorkerMetadata(db, id),
    async latestEntry(conversationId: number) {
      return (
        await db.get<{ id: number }>(
          "SELECT id FROM entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
          conversationId,
        )
      )?.id;
    },
    async nextBoundary(conversationId: number, after: string, limit: number) {
      const rows = await db.all<{ id: number }>(
        "SELECT id FROM entries WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT ?",
        conversationId,
        Number(after.split(":")[0]),
        limit + 1,
      );
      return { end: rows[Math.min(rows.length, limit) - 1]?.id, more: rows.length > limit };
    },
    async count(conversationId: number): Promise<number> {
      const row = await db.get<{ count: number }>(
        "SELECT count FROM batty_message_counts WHERE conversation_id = ?",
        conversationId,
      );
      return row?.count ?? 0;
    },
    async transferReceipts(conversationId: number, entryIds: readonly string[]) {
      if (!entryIds.length) return [];
      const request = "json_extract(s.record, '$.requestId')";
      const suffix = `substr(${request}, instr(${request}, ':') + 1)`;
      const taskId = `CASE WHEN instr(${suffix}, ':retry:') > 0
        THEN substr(${suffix}, 1, instr(${suffix}, ':retry:') - 1) ELSE ${suffix} END`;
      return db.all<TransferReceipt>(
        `SELECT json_extract(s.record, '$.entry') AS entry, ${request} AS requestId,
           t.conversation_id AS callerId, json_extract(t.record, '$.kind') AS taskKind,
           json_extract(t.record, '$.input.workerId') AS workerId,
           json_extract(t.record, '$.input.childId') AS childId,
           json_extract(t.record, '$.input.runId') AS runId,
           json_extract(t.record, '$.input.previous') AS previous,
           json_extract(t.record, '$.input.transferAction') AS action,
           coalesce(json_extract(t.record, '$.input.grantId'),
                    json_extract(t.record, '$.input.remoteAssignment.grantId')) AS grantId,
           json_extract(t.record, '$.input.steeringPeer') AS peerOrigin
         FROM submissions s LEFT JOIN tasks t
           ON t.id = CAST(${taskId} AS INTEGER) AND ${taskId} = CAST(t.id AS TEXT)
         WHERE s.conversation_id = ? AND json_extract(s.record, '$.entry') IN (${entryIds.map(() => "?").join(",")})
           AND (${request} GLOB 'batty-*' OR ${request} GLOB 'remote:*' OR ${request} GLOB 'remote-result:*')`,
        conversationId,
        ...entryIds.map(Number),
      );
    },
    async workerReportRange(parentId: ConversationId, childId: ConversationId, taskId: string) {
      // The progress receipt marks the report commit. Its latest admitted
      // delivery in this child is the assignment that was active at that point.
      const row = await db.get<{ minEntryId: EntryId; maxEntryId: EntryId; remote: string | null }>(
        `SELECT json_extract(s.record, '$.entry') AS minEntryId, receipt.id - 1 AS maxEntryId,
           json_type(delivery.record, '$.input.remoteAssignment') AS remote
         FROM documents receipt
         JOIN conversations c ON c.id = ?1 AND c.owner_conversation_id = ?2
         JOIN submissions s ON s.conversation_id = c.id
         JOIN tasks delivery
           ON delivery.id = CAST(substr(json_extract(s.record, '$.requestId'), length('batty-deliver:') + 1) AS INTEGER)
          AND json_extract(s.record, '$.requestId') = 'batty-deliver:' || delivery.id
         WHERE receipt.kind = ?3 AND receipt.scope_kind = 'session' AND receipt.owner_id = 0
           AND receipt.family = 1 AND receipt.key_value = ?4
           AND json_extract(s.record, '$.entry') < receipt.id
           AND delivery.kind = 'batty.delivery'
           AND json_extract(delivery.record, '$.input.childId') = c.id
         ORDER BY json_extract(s.record, '$.entry') DESC LIMIT 1`,
        childId,
        parentId,
        DeliveryRecord.definition.kind,
        progressReportKey(taskId),
      );
      if (row?.remote === null) return { minEntryId: row.minEntryId, maxEntryId: row.maxEntryId };
    },
    reportFileChanges: (reports: ReportRange[]) => readReportFileChanges(db, reports),
    async clientIds(
      conversationId: number,
      entryIds: readonly string[],
    ): Promise<Map<string, string>> {
      if (!entryIds.length) return new Map();
      const rows = await db.all<{ entry: number; requestId: string }>(
        `SELECT json_extract(record, '$.entry') AS entry, json_extract(record, '$.requestId') AS requestId
         FROM submissions WHERE conversation_id = ? AND json_extract(record, '$.entry') IN (${entryIds.map(() => "?").join(",")})`,
        conversationId,
        ...entryIds.map(Number),
      );
      return new Map(
        rows.filter((row) => row.requestId).map((row) => [String(row.entry), row.requestId]),
      );
    },
  };
}
