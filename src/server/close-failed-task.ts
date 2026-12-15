import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { RpcError } from "@/shared/rpc";
import { MemoryIndexDoc, type ClosedTask } from "./memory-documents";
import { encodeRuntimeNotice } from "./runtime-notices";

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

export async function closeFailedTask(
  main: Conversation,
  taskId: number,
  countThrough: (entry: number) => Promise<number>,
  context: Context,
): Promise<ClosedTask[]> {
  const ranges = await failedExchange(main, taskId, context);
  const closed: ClosedTask[] = [];
  for (const { after, through } of ranges) {
    const end = await countThrough(through);
    const start = await countThrough(after);
    // A worker can start between two passive notices without adding a memory leaf.
    if (through > after) closed.push({ after, through, start, count: end - start });
  }
  await main.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, main.id);
    const inbox = await tx.doc(InboxDoc, main.id);
    if (
      live.run ||
      inbox.items.length ||
      live.runFailure?.reason !== "model_error" ||
      live.runFailure.taskId !== taskId
    )
      noFailedTask();
    const index = await tx.doc(MemoryIndexDoc, main.id);
    index.closedTasks = [...(index.closedTasks ?? []), ...closed];
    await tx.appendEntry(main.id, {
      kind: "batty.closed-task",
      data: { taskId, ranges: closed },
      model: [
        {
          role: "user",
          content: encodeRuntimeNotice({
            kind: "system",
            text: "[Batty: the user chose Rewind. The failed exchange remains in history, outside active context. Its active subagents continue and deliver directly to the user. Do not retry or retrieve the exchange without an explicit user request. All provider refusals stand.]",
            data: {
              directDelivery: {
                text: "Rewind complete. The failed exchange stays in chat history.",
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
