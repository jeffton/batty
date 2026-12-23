import type { JsonValue } from "@earendil-works/chord/json";
import type { Conversation, ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import type { MessagePresentation } from "./message-presentation";
import { MemoryIndexDoc } from "./memory-documents";
import { DeliveryRecord } from "./orchestration-history";
import { OrchestrationDoc, WorkerDoc, type DeliveryInput } from "./orchestration-state";
import { decodeRuntimeNotice } from "./runtime-notices";

export type AssignmentSource = TaskId | string;

// Durable mints task and entry IDs in one increasing namespace. The ID of
// each local delivery (or the peer's originating tool) pins its own launch,
// regardless of later worker reuse, archival, or a delayed command reply.
export async function wasRewound(tx: Tx, recipient: ConversationId, source: AssignmentSource) {
  if ((await tx.doc(OrchestrationDoc)).mainId !== recipient) return false;
  const { closedTasks } = await tx.doc(MemoryIndexDoc, recipient);
  if (!closedTasks?.length) return false;
  const prefix = `tool:${recipient}:`;
  if (typeof source === "string" && !source.startsWith(prefix)) return false;
  const launch = typeof source === "string" ? Number(source.slice(prefix.length)) : source;
  if (!closedTasks.some(({ after, through }) => after < launch && launch <= through)) return false;
  if (typeof source === "string") return true;
  const task = await tx.task(source);
  if (task?.conversationId !== recipient) return false;
  if (task.kind === "batty.await-group" || task.kind === "batty.remote-join") return true;
  const input = task.input as Pick<DeliveryInput, "remoteAssignment" | "runId">;
  return task.kind === "batty.delivery" && !input.remoteAssignment && !input.runId;
}

export async function appendRewoundDelivery(
  tx: Tx,
  recipient: ConversationId,
  content: string,
  report?: string,
) {
  const { runtimeNotice, runtimePresentation, subagent } = decodeRuntimeNotice(content)!.data!;
  const { text: title, markdown } =
    report === undefined
      ? (runtimeNotice as { text: string; markdown: string })
      : {
          text: `Subagent ${(subagent as { sessionId: string }).sessionId} report`,
          markdown: report,
        };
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

export async function acceptsChild(tx: Tx, parentId: ConversationId, owner?: TaskId<string>) {
  if (owner === undefined) return true;
  const { completion } = await tx.doc(WorkerDoc, parentId);
  if (completion?.owner !== owner || completion.retiring) return false;
  const task = await tx.task(owner);
  return task !== undefined && !task.abortRequested && task.state.status !== "terminal";
}

export async function submitProgress(
  tx: Tx,
  parent: Pick<Conversation, "admit" | "id">,
  source: AssignmentSource,
  requestId: string,
  content: string,
  report: string,
  owner?: TaskId<string>,
) {
  if (!(await acceptsChild(tx, parent.id, owner))) return;
  if (await tx.submissionByRequest(parent.id, requestId)) return;
  if (await wasRewound(tx, parent.id, source)) {
    const receipt = await tx.doc(DeliveryRecord, requestId, {});
    if (!receipt.directDelivered) {
      await appendRewoundDelivery(tx, parent.id, content, report);
      receipt.directDelivered = true;
    }
    return;
  }
  await parent.admit(tx, { type: "input", content, whenBusy: "steer", requestId });
}
