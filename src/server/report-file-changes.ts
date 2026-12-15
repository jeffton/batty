import { setImmediate } from "node:timers/promises";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { AgentTurnFileChange } from "@/shared/types";
import { isAnswer, messageChanges, type DurableFileChange } from "./agent-turn-file-changes";
import { filePatches } from "./file-diff";

export interface ReportRange {
  childId: number;
  minEntryId: number;
  maxEntryId: number;
  messageId: string;
}

const PAGE = 200;

async function reportEvents(db: SqliteDatabase, reports: ReportRange[]) {
  const { childId, minEntryId, maxEntryId: earliest } = reports[0]!;
  const events: { id: number; answer: boolean }[] = [];
  let end = reports.at(-1)!.maxEntryId;
  while (end >= minEntryId) {
    // Read backwards to the first relevant turn boundary. Do not unpack any
    // file content until we know which mutations contribute to a report.
    const rows = await db.all<{ id: number; mutation: number; candidate: string | null }>(
      `SELECT id, instr(record, '"battyFileChanges"') AS mutation,
         CASE WHEN instr(record, '"stopReason"') THEN record END AS candidate
       FROM entries WHERE conversation_id = ? AND id BETWEEN ? AND ?
       ORDER BY id DESC LIMIT ?`,
      childId,
      minEntryId,
      end,
      PAGE,
    );
    for (const { id, mutation, candidate } of rows) {
      const entry = candidate && (JSON.parse(candidate) as EntryRecord);
      const answer = Boolean(
        entry && entry.model?.some((m) => m.role === "assistant" && isAnswer(m)),
      );
      if (answer && id <= earliest) return events;
      if (mutation || answer) events.push({ id, answer });
    }
    if (rows.length < PAGE) break;
    end = rows.at(-1)!.id - 1;
    await setImmediate();
  }
  return events;
}

export async function readReportFileChanges(db: SqliteDatabase, reports: ReportRange[]) {
  const pending: DurableFileChange[] = [];
  const ranges = new Map<string, [number, number]>();
  // The delivery's first entry uniquely identifies the assignment. Its reports
  // are successive snapshots, even when submitted to the parent out of order.
  for (const group of Map.groupBy(reports, (report) => report.minEntryId).values()) {
    group.sort((a, b) => a.maxEntryId - b.maxEntryId);
    const events = await reportEvents(db, group);
    const mutations: EntryRecord[] = [];
    let range: [number, number] | undefined;
    for (const { childId, maxEntryId, messageId } of group) {
      const ids: number[] = [];
      while (events.length && events.at(-1)!.id <= maxEntryId) {
        const { id, answer } = events.pop()!;
        if (answer) {
          ids.length = 0;
          mutations.length = 0;
          range = undefined;
        } else ids.push(id);
      }
      for (let i = 0; i < ids.length; i += PAGE) {
        const batch = ids.slice(i, i + PAGE);
        // Keep the full-record projection for the diff content codec.
        const rows = await db.all<{ record: string }>(
          `SELECT e.record FROM entries e WHERE e.conversation_id = ?
            AND e.id IN (${batch.map(() => "?").join(",")}) ORDER BY e.id`,
          childId,
          ...batch,
        );
        for (const row of rows) mutations.push(JSON.parse(row.record) as EntryRecord);
        await setImmediate();
      }
      if (ids.length) {
        const start = pending.length;
        for (const change of messageChanges(mutations)) pending.push(change);
        range = start < pending.length ? [start, pending.length] : undefined;
      }
      if (range) ranges.set(messageId, range);
    }
    await setImmediate();
  }
  const patches = await filePatches(pending);
  const result = new Map<string, AgentTurnFileChange[]>();
  for (const [id, range] of ranges) result.set(id, patches.slice(...range));
  return result;
}
