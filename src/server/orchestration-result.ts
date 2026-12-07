import {
  InboxDoc,
  type ConversationId,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import { describePresentation, type MessagePresentation } from "./message-presentation";
import { encodeRuntimeNotice } from "./runtime-notices";
import { DeliveryRecord } from "./orchestration-history";

export type WorkerResult = {
  status: string;
  text?: string;
  presentation?: MessagePresentation;
};

export function localResultKey(assignmentId: string | number) {
  return `batty-report:${assignmentId}`;
}

export function workerResultNotice(
  sessionId: string,
  assignmentId: string | number,
  { status, text, presentation }: WorkerResult,
  prompt?: string,
) {
  const markdown = text ?? status;
  const title = status === "completed" ? "result" : status;
  return encodeRuntimeNotice({
    kind: "subagent",
    text: `[subagent ${sessionId} result]\n${describePresentation(markdown, presentation)}`,
    data: {
      runtimeNotice: { text: `Subagent ${sessionId} ${title}`, markdown },
      ...(presentation ? { runtimePresentation: presentation } : {}),
      subagent: {
        sessionId,
        assignmentId: String(assignmentId),
        status,
        ...(prompt === undefined ? {} : { prompt }),
      },
    },
  });
}

export async function workerResultReceipt(tx: Tx, recipient: ConversationId, requestId: string) {
  const state = await tx.doc(DeliveryRecord, `worker-result:${recipient}:${requestId}`, {});
  const submission =
    state.resultSubmission === undefined
      ? await tx.submissionByRequest(recipient, requestId)
      : await tx.submission(state.resultSubmission);
  const committed =
    submission?.entry !== undefined ||
    (submission?.status === "queued" && submission.id === state.resultSubmission) ||
    (await previouslyJoined(tx, recipient, requestId));
  return { state, submission, committed };
}

async function previouslyJoined(tx: Tx, recipient: ConversationId, requestId: string) {
  const key = requestId.startsWith("batty-report:")
    ? requestId.slice("batty-report:".length)
    : requestId;
  const { join, joinPresentationTask } = await tx.doc(DeliveryRecord, key, {});
  if (join !== undefined) {
    const receipts = await Promise.all(
      ["batty-join", "batty-join-group"].map((kind) =>
        tx.submissionByRequest(recipient, `${kind}:${join}`),
      ),
    );
    if (receipts.some((receipt) => receipt?.entry !== undefined || receipt?.status === "queued"))
      return true;
  }
  if (joinPresentationTask !== undefined) {
    const task = await tx.task(joinPresentationTask);
    return (
      task?.conversationId === recipient &&
      task.state.status === "terminal" &&
      task.state.outcome.status === "completed"
    );
  }
  return false;
}

export async function stageWorkerResults(
  tx: Tx,
  recipient: ConversationId,
  results: { requestId: string; content: string }[],
): Promise<SubmissionId[]> {
  const receipts = await Promise.all(
    results.map(({ requestId }) => workerResultReceipt(tx, recipient, requestId)),
  );
  const inbox = await tx.doc(InboxDoc, recipient);
  const queued = new Set(inbox.items.map((item) => item.id));
  const staged: SubmissionId[] = [];
  for (const [index, { requestId, content }] of results.entries()) {
    const { state, submission, committed } = receipts[index]!;
    if (committed || (submission?.status === "queued" && queued.has(submission.id))) continue;
    const id =
      submission?.status === "queued"
        ? submission.id
        : (
            await tx.createSubmission({
              conversationId: recipient,
              type: "input",
              status: "queued",
              requestId: submission ? `${requestId}:retry:${submission.id}` : requestId,
            })
          ).id;
    state.resultSubmission = id;
    inbox.items.push({ id, content, mode: "steer", onAbort: "keep" });
    staged.push(id);
  }
  return staged;
}
