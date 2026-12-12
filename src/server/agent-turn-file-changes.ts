import { setImmediate } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import type { Cursor, EntryRecord, Page } from "@earendil-works/pi-durable";
import type { AgentTurnFileChange } from "@/shared/types";

export interface DurableFileChange extends AgentTurnFileChange {
  order?: number;
  before: string | null;
  after: string;
}

function mutationsOf(entry: EntryRecord) {
  return (entry.model ?? []).flatMap((message) =>
    message.role === "toolResult"
      ? ((message.details as { battyFileChanges?: DurableFileChange[] } | undefined)
          ?.battyFileChanges ?? [])
      : [],
  );
}

function patches(mutations: DurableFileChange[]) {
  mutations.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const changes = new Map<string, DurableFileChange>();
  for (const change of mutations) {
    const first = changes.get(change.path);
    changes.set(change.path, { ...change, before: first ? first.before : change.before });
  }
  return [...changes.values()]
    .filter((change) => change.before !== change.after)
    .sort((left, right) => left.path.localeCompare(right.path))
    .map(({ path, before, after }) => ({
      path,
      patch: generateUnifiedPatch(path, before ?? "", after),
    }));
}

export function isAnswer(message: AssistantMessage) {
  return (
    message.stopReason === "stop" ||
    message.stopReason === "length" ||
    (message.stopReason === "toolUse" &&
      !message.content.some((block) => block.type === "toolCall"))
  );
}

export function messageDiffs(entries: readonly EntryRecord[]) {
  return patches(entries.flatMap(mutationsOf));
}

export async function readTurnFileChanges(
  pageBefore: (cursor?: Cursor) => Promise<Page<EntryRecord, Cursor>>,
) {
  const entries: EntryRecord[] = [];
  let cursor;
  do {
    const page = await pageBefore(cursor);
    const boundary = page.items.findIndex((entry) =>
      entry.model?.some((candidate) => candidate.role === "assistant" && isAnswer(candidate)),
    );
    const current = boundary < 0 ? page.items : page.items.slice(0, boundary);
    entries.push(...current.filter((entry) => mutationsOf(entry).length));
    cursor = boundary < 0 ? page.next : undefined;
  } while (cursor);
  return messageDiffs(entries.reverse());
}

export interface ReportRange {
  childId: number;
  minEntryId: number;
  maxEntryId: number;
  messageId: string;
}

export async function readReportFileChanges(
  reports: ReportRange[],
  read: (child: number, from: number, to: number, limit: number) => Promise<EntryRecord[]>,
) {
  const result = new Map<string, AgentTurnFileChange[]>();
  // A delivery's first entry uniquely identifies the assignment. Its reports
  // are successive snapshots, even when submitted to the parent out of order.
  for (const group of Map.groupBy(reports, (report) => report.minEntryId).values()) {
    const mutations: DurableFileChange[] = [];
    let changes: AgentTurnFileChange[] = [];
    let from = group[0]!.minEntryId;
    for (const { childId, maxEntryId, messageId } of group.sort(
      (a, b) => a.maxEntryId - b.maxEntryId,
    )) {
      let changed = false;
      while (from <= maxEntryId) {
        const entries = await read(childId, from, maxEntryId, 200);
        for (const entry of entries) {
          if (entry.model?.some((message) => message.role === "assistant" && isAnswer(message))) {
            mutations.length = 0;
            changed = true;
          } else {
            const next = mutationsOf(entry);
            if (next.length) {
              mutations.push(...next);
              changed = true;
            }
          }
        }
        from = entries.length === 200 ? entries.at(-1)!.id + 1 : maxEntryId + 1;
        await setImmediate();
      }
      if (changed) changes = patches(mutations);
      if (changes.length) result.set(messageId, changes);
    }
  }
  return result;
}
