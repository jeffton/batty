import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import type { OwnerInputs } from "@/shared/owner-api";
import { RpcError } from "@/shared/rpc";
import { MemoryIndexDoc, type ClosedTask } from "./memory-documents";
import { decodeRuntimeNotice, encodeRuntimeNotice } from "./runtime-notices";

type Selection = OwnerInputs["main.rewind"];
export type RewindTarget = Selection | OwnerInputs["main.closeFailedTask"];

function invalidSelection(): never {
  throw new RpcError("BAD_INPUT", "Choose a user message in the current conversation.");
}

async function selectedExchange(
  main: Conversation,
  { before, through }: Selection,
  context: Context,
) {
  if (
    !Number.isSafeInteger(before) ||
    !Number.isSafeInteger(through) ||
    before < 1 ||
    through < before
  )
    invalidSelection();
  const ranges = [];
  let after = before - 1;
  let cursor;
  do {
    const page = await main.entries(
      { order: "ascending", minEntryId: before as EntryId, maxEntryId: through as EntryId },
      100,
      cursor,
      context,
    );
    if (!cursor) {
      const entry = page.items[0];
      const input = entry?.model?.[0];
      if (
        entry?.id !== before ||
        entry.kind !== "pi.user" ||
        input?.role !== "user" ||
        decodeRuntimeNotice(input.content)
      )
        invalidSelection();
    }
    for (const notice of page.items) {
      if (notice.kind !== "batty.cron-result" && notice.kind !== "batty.system-notification")
        continue;
      ranges.push({ after, through: notice.id - 1 });
      after = notice.id;
    }
    cursor = page.next;
  } while (cursor);
  ranges.push({ after, through });
  return ranges;
}

function noFailedTask(): never {
  throw new RpcError("BAD_INPUT", "This is no longer the current failed task.");
}

async function failedExchange(main: Conversation, taskId: number, context: Context) {
  const ranges: { after: number; through: number }[] = [];
  const attempts = new Set<number>();
  let through: number | undefined;
  let cursor;
  do {
    const page = await main.entries({}, 100, cursor, context);
    for (const entry of page.items) {
      const assistant = entry.model?.find((message) => message.role === "assistant");
      if (through === undefined && assistant?.stopReason === "error") {
        if (entry.byTaskId !== taskId) noFailedTask();
        through = entry.id;
      }
      if (
        entry.kind === "batty.closed-task" ||
        assistant?.stopReason === "stop" ||
        assistant?.stopReason === "length" ||
        (assistant?.stopReason === "aborted" && (!entry.byTaskId || !attempts.has(entry.byTaskId)))
      ) {
        if (!through) noFailedTask();
        ranges.push({ after: entry.id, through });
        return ranges;
      }
      if (!through) continue;
      if (assistant && entry.byTaskId) attempts.add(entry.byTaskId);
      // Passive notifications are already delivered and do not belong to a Pi run.
      if (entry.model?.length && entry.kind.startsWith("batty.")) {
        ranges.push({ after: entry.id, through });
        through = entry.id - 1;
      }
    }
    cursor = page.next;
  } while (cursor);
  if (!through) noFailedTask();
  ranges.push({ after: 0, through });
  return ranges;
}

export async function rewind(
  main: Conversation,
  target: RewindTarget,
  countThrough: (entry: number) => Promise<number>,
  context: Context,
): Promise<ClosedTask[]> {
  const ranges =
    "taskId" in target
      ? await failedExchange(main, target.taskId, context)
      : await selectedExchange(main, target, context);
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
    if ("taskId" in target) {
      if (live.runFailure?.reason !== "model_error" || live.runFailure.taskId !== target.taskId)
        noFailedTask();
    } else {
      if ((await tx.latestEntryId(main.id)) !== target.through)
        throw new RpcError("BAD_INPUT", "The conversation changed. Review it before rewinding.");
      if (
        index.closedTasks?.some(
          ({ after, through }) => after < target.before && target.before <= through,
        )
      )
        invalidSelection();
    }
    index.closedTasks = [...(index.closedTasks ?? []), ...closed];
    await tx.appendEntry(main.id, {
      kind: "batty.closed-task",
      data: { ...target, ranges: closed },
      model: [
        {
          role: "user",
          content: encodeRuntimeNotice({
            kind: "system",
            text: "[Batty: the user chose Rewind. The selected exchange remains in history, outside active context. Its active subagents continue and deliver directly to the user. Do not retry or retrieve the exchange without an explicit user request. All provider refusals stand.]",
            data: {
              directDelivery: {
                text: "Rewind complete. The selected messages stay in chat history.",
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
