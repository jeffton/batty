import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import type { OwnerInputs } from "@/shared/owner-api";
import { RpcError } from "@/shared/rpc";
import { isRewindReply } from "@/shared/rewind";
import { MemoryIndexDoc, SessionMemory, type ClosedTask } from "./memory-documents";
import { normalizeMessage } from "./pi-state";
import { encodeRuntimeNotice } from "./runtime-notices";

export type RewindSelection = OwnerInputs["main.rewind"];
export type ExcludeRangeSelection = OwnerInputs["main.exclude-ranges"]["ranges"][number];
export type ExcludeRangesResult = { excluded: ClosedTask[]; latestEntryId: number };

function invalidSelection(): never {
  throw new RpcError("BAD_INPUT", "Choose a completed reply with later conversation to rewind.");
}

async function selectedExchange(
  main: Conversation,
  { after, through }: RewindSelection,
  previous: readonly ClosedTask[] | undefined,
  context: Context,
) {
  const hidden = (id: number) => previous?.some((range) => range.after < id && id <= range.through);
  if (
    !Number.isSafeInteger(after) ||
    !Number.isSafeInteger(through) ||
    after < 1 ||
    through <= after ||
    hidden(after)
  )
    invalidSelection();

  const ranges = [];
  let start = after;
  let later = false;
  let cursor;
  do {
    const page = await main.entries(
      { order: "ascending", minEntryId: after as EntryId, maxEntryId: through as EntryId },
      100,
      cursor,
      context,
    );
    if (!cursor) {
      const entry = page.items[0];
      const message = entry?.model?.[0];
      if (entry?.id !== after || entry.kind !== "pi.assistant" || message?.role !== "assistant")
        invalidSelection();
      const reply = normalizeMessage(message, 0);
      if (!reply || !isRewindReply(reply)) invalidSelection();
    }
    for (const entry of page.items) {
      if (entry.kind === "batty.cron-result" || entry.kind === "batty.system-notification") {
        ranges.push({ after: start, through: entry.id - 1 });
        start = entry.id;
      } else if (
        entry.id > after &&
        (entry.kind === "pi.user" || entry.kind === "pi.assistant") &&
        !hidden(entry.id)
      ) {
        later = true;
      }
    }
    cursor = page.next;
  } while (cursor);
  if (!later) invalidSelection();
  ranges.push({ after: start, through });
  return ranges;
}

export async function rewind(
  main: Conversation,
  target: RewindSelection,
  previous: readonly ClosedTask[] | undefined,
  countThrough: (entry: number) => Promise<number>,
  context: Context,
): Promise<ClosedTask[]> {
  const ranges = await selectedExchange(main, target, previous, context);
  const closed: ClosedTask[] = [];
  for (const { after, through } of ranges) {
    // A worker can start between two passive notices without adding a memory leaf.
    if (through <= after) continue;
    const end = await countThrough(through);
    const start = await countThrough(after);
    closed.push({ after, through, start, count: end - start });
  }
  await main.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, main.id);
    const inbox = await tx.doc(InboxDoc, main.id);
    if (live.run || inbox.items.length)
      throw new RpcError("BAD_INPUT", "Wait for the main conversation to finish before rewinding.");
    const index = await tx.doc(MemoryIndexDoc, main.id);
    if ((await tx.latestEntryId(main.id)) !== target.through)
      throw new RpcError("BAD_INPUT", "The conversation changed. Review it before rewinding.");
    // Keep even a previously summarized reply verbatim at the start of the active tail.
    const session = await tx.doc(SessionMemory, main.id);
    session.boundary = Math.min(session.boundary, target.after);
    index.closedTasks = [...(index.closedTasks ?? []), ...closed];
    await tx.appendEntry(main.id, {
      kind: "batty.closed-task",
      data: { ...target, ranges: closed },
      model: [
        {
          role: "user",
          content: encodeRuntimeNotice({
            kind: "system",
            text: "[Batty: the user chose Rewind. The rewound portion remains in history, outside active context. Its active subagents continue and deliver directly to the user. Do not retry or retrieve that portion without an explicit user request. All provider refusals stand.]",
            data: {
              directDelivery: {
                text: "Rewind complete. The conversation stays in chat history.",
              },
            },
          }),
          timestamp: Date.now(),
        },
      ],
    });
    delete live.runFailure;
  }, context);
  return closed;
}

function invalidExcludeRange(message: string): never {
  throw new RpcError("BAD_INPUT", message);
}

function rangesOverlap(
  candidates: readonly { after: number; through: number }[],
  existing: readonly { after: number; through: number }[],
): boolean {
  return candidates.some((candidate) =>
    existing.some((range) => candidate.after < range.through && range.after < candidate.through),
  );
}

export async function excludeRanges(
  main: Conversation,
  selection: readonly ExcludeRangeSelection[],
  previous: readonly ClosedTask[] | undefined,
  countThrough: (entry: number) => Promise<number>,
  context: Context,
): Promise<ExcludeRangesResult> {
  if (!Array.isArray(selection) || selection.length === 0)
    invalidExcludeRange("Specify at least one range to exclude.");

  let hasThroughLatest = false;
  for (let i = 0; i < selection.length; i++) {
    const item = selection[i];
    if (!item || typeof item !== "object" || Array.isArray(item))
      invalidExcludeRange("Each excluded range must be an object.");
    if (!Number.isSafeInteger(item.after) || item.after < 0)
      invalidExcludeRange("Excluded range 'after' must be a non-negative integer.");
    if (item.throughLatest !== undefined && typeof item.throughLatest !== "boolean")
      invalidExcludeRange("Excluded range 'throughLatest' must be a boolean.");
    if (item.throughLatest) {
      if (i !== selection.length - 1)
        invalidExcludeRange("throughLatest is only allowed on the last excluded range.");
      if (item.through !== undefined)
        invalidExcludeRange("Specify either 'through' or 'throughLatest', not both.");
      hasThroughLatest = true;
    } else if (!Number.isSafeInteger(item.through) || item.through <= item.after) {
      invalidExcludeRange("Excluded range must satisfy after < through.");
    }
  }

  const initialLatest = await main.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, main.id);
    const inbox = await tx.doc(InboxDoc, main.id);
    if (live.run || inbox.items.length)
      throw new RpcError(
        "BAD_INPUT",
        "Wait for the main conversation to finish before excluding ranges.",
      );
    return tx.latestEntryId(main.id);
  }, context);

  if (initialLatest === undefined || initialLatest < 1)
    invalidExcludeRange("Main conversation has no entries to exclude.");

  const resolved = selection.map((item) => ({
    after: item.after,
    through: item.throughLatest ? initialLatest : item.through!,
  }));
  for (const range of resolved) {
    if (range.through <= range.after || range.through > initialLatest)
      invalidExcludeRange("Excluded range must satisfy after < through <= latestEntryId.");
  }

  const sorted = [...resolved].sort((a, b) => a.after - b.after);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1]!.through > sorted[i]!.after)
      invalidExcludeRange("Excluded ranges must not overlap.");
  }
  if (previous?.length && rangesOverlap(sorted, previous))
    invalidExcludeRange("Excluded ranges must not overlap existing rewound ranges.");

  const closed: ClosedTask[] = [];
  for (const { after, through } of sorted) {
    const end = await countThrough(through);
    const start = await countThrough(after);
    closed.push({ after, through, start, count: end - start });
  }

  let latestEntryId = initialLatest;
  await main.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, main.id);
    const inbox = await tx.doc(InboxDoc, main.id);
    if (live.run || inbox.items.length)
      throw new RpcError(
        "BAD_INPUT",
        "Wait for the main conversation to finish before excluding ranges.",
      );
    const currentLatest = await tx.latestEntryId(main.id);
    if (currentLatest === undefined || currentLatest < 1)
      invalidExcludeRange("Main conversation has no entries to exclude.");
    if (hasThroughLatest && currentLatest !== initialLatest)
      throw new RpcError("BAD_INPUT", "The conversation changed. Retry excluding ranges.");
    if (sorted.some((range) => range.through > currentLatest))
      invalidExcludeRange("Excluded range exceeds latest conversation entry.");
    const index = await tx.doc(MemoryIndexDoc, main.id);
    const existing = index.closedTasks ?? [];
    if (rangesOverlap(sorted, existing))
      invalidExcludeRange("Excluded ranges must not overlap existing rewound ranges.");
    index.closedTasks = [...existing, ...closed];
    latestEntryId = currentLatest;
  }, context);

  return { excluded: closed, latestEntryId };
}
