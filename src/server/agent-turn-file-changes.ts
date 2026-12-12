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

export function messageDiffs(entries: readonly EntryRecord[]) {
  const mutations = entries.flatMap(mutationsOf);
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
