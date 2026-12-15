import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import type { OwnerInputs } from "@/shared/owner-api";
import { RpcError } from "@/shared/rpc";
import { isRewindReply } from "@/shared/rewind";
import { MemoryIndexDoc, SessionMemory, type ClosedTask } from "./memory-documents";
import { normalizeMessage } from "./pi-state";
import { encodeRuntimeNotice } from "./runtime-notices";

export type RewindSelection = OwnerInputs["main.rewind"];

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
