import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation, type TaskId } from "@earendil-works/pi-durable";
import { RpcError } from "@/shared/rpc";
import { MemoryIndexDoc, type ClosedTask } from "./memory-documents";
import { OrchestrationDoc } from "./orchestration-state";
import { encodeRuntimeNotice } from "./runtime-notices";

function noFailedTask(): never {
  throw new RpcError("BAD_INPUT", "This is no longer the current failed task.");
}

async function failedExchange(main: Conversation, taskId: number, context: Context) {
  const ranges: { after: number; through: number }[] = [];
  const calls = new Set<number>();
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
        return { ranges, calls };
      }
      if (!through) continue;
      if (assistant && entry.byTaskId) attempts.add(entry.byTaskId);
      if (entry.byTaskId && entry.kind === "pi.tool-result") calls.add(entry.byTaskId);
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
  return { ranges, calls };
}

export async function closeFailedTask(
  main: Conversation,
  taskId: number,
  countThrough: (entry: number) => Promise<number>,
  context: Context,
  pendingRemote: number[],
): Promise<ClosedTask[]> {
  const { ranges, calls } = await failedExchange(main, taskId, context);
  const closed: ClosedTask[] = [];
  for (const { after, through } of ranges) {
    const end = await countThrough(through);
    const start = await countThrough(after);
    if (end > start) closed.push({ after, through, start, count: end - start });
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
    const registry = await tx.doc(OrchestrationDoc);
    // Nested calls (e.g. Code Mode) contribute only their outer tool result to main.
    const earliestCall = Array.from(calls).reduce((first, id) => Math.min(first, id), Infinity);
    for (const id of [...Object.keys(registry.calls).map(Number), ...pendingRemote]) {
      if (id < earliestCall) continue;
      let taskId: number | undefined = id;
      while (taskId !== undefined) {
        if (calls.has(taskId))
          throw new RpcError(
            "BAD_INPUT",
            "A subagent from this exchange has no confirmed result yet.",
          );
        taskId = (await tx.task(taskId as TaskId))?.owner;
      }
    }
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
            text: "[Batty: the user closed a failed task and started a new topic. The failed exchange remains in history, outside active context. Do not retry it or retrieve it without an explicit user request. All provider refusals stand.]",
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
