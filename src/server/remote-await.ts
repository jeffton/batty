import type { EventEmitter } from "node:events";
import type { Conversation, ConversationId, TaskId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { NodeOutputs } from "../shared/node-api";
import { RpcError } from "../shared/rpc";
import { acceptsChild, type AssignmentSource } from "./rewound-delivery";
import { deliverRewoundResult } from "./orchestration-result";
import { DeliveryRecord } from "./orchestration-history";

export function remoteAssignmentFailure(error: unknown) {
  if (
    error instanceof RpcError &&
    ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "BAD_INPUT", "UPGRADE_REQUIRED"].includes(error.code)
  )
    return { status: "failed", text: String(error) };
}

export async function waitForRemoteAssignment(
  changes: EventEmitter,
  node: string,
  assignment: () => Promise<NodeOutputs["node.assignment"]>,
  signal?: AbortSignal,
): Promise<NodeOutputs["node.assignment"]> {
  // Subscribe before checking status: a terminal commit can race the first fetch.
  let dirty = true;
  let wake: (() => void) | undefined;
  const changed = (peer: string) => {
    if (peer !== node) return;
    dirty = true;
    wake?.();
  };
  const aborted = () => wake?.();
  changes.on("catalog", changed);
  signal?.addEventListener("abort", aborted);
  try {
    for (;;) {
      signal?.throwIfAborted();
      dirty = false;
      try {
        const result = await assignment();
        signal?.throwIfAborted();
        if (result.status !== "running") return result;
      } catch (error) {
        signal?.throwIfAborted();
        const failure = remoteAssignmentFailure(error);
        if (failure) return failure;
        console.error(`Remote ${node} await reconnect`, error);
        changes.emit("catalog-refresh", node);
      }
      if (!dirty) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
  } finally {
    changes.off("catalog", changed);
    signal?.removeEventListener("abort", aborted);
  }
}

export function remoteResultKey(node: string, assignmentId: string, parentId: ConversationId) {
  return `remote-result:${node}:${assignmentId}:${parentId}`;
}

export async function submitRemoteResult(
  parent: Conversation,
  requestId: string,
  content: string,
  source?: AssignmentSource,
  owner?: TaskId<string>,
) {
  await parent.commit(async (tx) => {
    if (!(await acceptsChild(tx, parent.id, owner))) return;
    if (
      source !== undefined &&
      (await deliverRewoundResult(tx, parent.id, source, requestId, content))
    )
      return;
    if ((await tx.doc(DeliveryRecord, requestId, {})).join !== undefined) return;
    await parent.admit(tx, {
      type: "input",
      whenBusy: "steer",
      onAbort: "keep",
      requestId,
      content,
    });
  }, context);
}
