import type { JsonValue } from "@earendil-works/chord/json";
import type {
  Conversation,
  ConversationId,
  TaskId,
  ToolTaskInput,
  Tx,
} from "@earendil-works/pi-durable";
import type { MessagePresentation } from "./message-presentation";
import { MemoryIndexDoc } from "./memory-documents";
import { DeliveryRecord } from "./orchestration-history";
import { OrchestrationDoc } from "./orchestration-state";
import { decodeRuntimeNotice } from "./runtime-notices";

export type AssignmentSource = TaskId | string;

// A local assignment is a delivery task. A peer returns the original tool request,
// even when the command reply or an intermediate catalog update was lost.
export async function wasRewound(tx: Tx, recipient: ConversationId, source: AssignmentSource) {
  const registry = await tx.doc(OrchestrationDoc);
  if (registry.mainId !== recipient) return false;
  const { closedTasks } = await tx.doc(MemoryIndexDoc, recipient);
  if (!closedTasks?.length) return false;
  let id: TaskId | undefined;
  if (typeof source === "string") {
    const prefix = `tool:${recipient}:`;
    if (!source.startsWith(prefix)) return false;
    id = Number(source.slice(prefix.length)) as TaskId;
  } else {
    id = (await tx.doc(DeliveryRecord, String(source), {})).sourceTool;
    if (id === undefined) {
      const active = Object.entries(registry.calls).find(([, call]) => call.taskId === source);
      if (active) id = Number(active[0]) as TaskId;
    }
  }
  while (id !== undefined) {
    const task = await tx.task(id);
    if (task?.kind !== "pi.tool" || task.conversationId !== recipient) return false;
    const input = task.input as ToolTaskInput;
    if (input.kind === "model")
      return closedTasks.some(
        ({ after, through }) => after < input.assistant && input.assistant <= through,
      );
    id = input.parent;
  }
  return false;
}

export async function appendRewoundDelivery(tx: Tx, recipient: ConversationId, content: string) {
  const notice = decodeRuntimeNotice(content)!;
  const { runtimeNotice, runtimePresentation } = notice.data!;
  const { text: title, markdown } = runtimeNotice as { text: string; markdown: string };
  const errors = (runtimePresentation as MessagePresentation | undefined)?.importErrors ?? [];
  await tx.appendEntry(recipient, {
    kind: "batty.rewound-delivery",
    data: {
      text: [
        `**${title}**`,
        markdown,
        ...errors.map((error) => `Remote file import failed: ${error}`),
      ].join("\n\n"),
      timestamp: Date.now(),
      ...(runtimePresentation ? { presentation: runtimePresentation as JsonValue } : {}),
    },
  });
}

export async function submitProgress(
  tx: Tx,
  parent: Pick<Conversation, "admit" | "id">,
  source: AssignmentSource,
  requestId: string,
  content: string,
) {
  if (await tx.submissionByRequest(parent.id, requestId)) return;
  if (await wasRewound(tx, parent.id, source)) {
    const receipt = await tx.doc(DeliveryRecord, requestId, {});
    if (!receipt.directDelivered) {
      await appendRewoundDelivery(tx, parent.id, content);
      receipt.directDelivered = true;
    }
    return;
  }
  await parent.admit(tx, { type: "input", content, whenBusy: "steer", requestId });
}
