import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { RpcError } from "@/shared/rpc";
import { MemoryIndexDoc, type ClosedTask } from "./memory-documents";
import { encodeRuntimeNotice } from "./runtime-notices";

function noFailedTask(): never {
  throw new RpcError("BAD_INPUT", "This is no longer the current failed task.");
}

async function failedInterval(main: Conversation, context: Context) {
  let through: number | undefined;
  let cursor;
  do {
    const page = await main.entries({}, 100, cursor, context);
    for (const entry of page.items) {
      const assistant = entry.model?.find((message) => message.role === "assistant");
      if (assistant?.stopReason === "error") through ??= entry.id;
      if (
        entry.kind === "batty.closed-task" ||
        assistant?.stopReason === "stop" ||
        assistant?.stopReason === "length"
      ) {
        if (!through) noFailedTask();
        return { after: entry.id, through };
      }
    }
    cursor = page.next;
  } while (cursor);
  if (!through) noFailedTask();
  return { after: 0, through };
}

export async function closeFailedTask(
  main: Conversation,
  taskId: number,
  countThrough: (entry: number) => Promise<number>,
  context: Context,
): Promise<ClosedTask> {
  const { after, through } = await failedInterval(main, context);
  const end = await countThrough(through);
  const start = await countThrough(after);
  const closed = { after, through, start, count: end - start };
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
    index.closedTasks = [...(index.closedTasks ?? []), closed];
    await tx.appendEntry(main.id, {
      kind: "batty.closed-task",
      data: { taskId, ...closed },
      model: [
        {
          role: "user",
          content: encodeRuntimeNotice({
            kind: "system",
            text: "[Batty: the user closed a failed task and started a new topic. The failed exchange remains in history, outside active context. Do not retry it. All provider refusals stand.]",
            data: {
              directDelivery: {
                text: "New topic. The failed exchange is saved in history, outside the active context.",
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
