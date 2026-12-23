import type { EventEmitter } from "node:events";
import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, TaskId } from "@earendil-works/pi-durable";
import { RpcError } from "../shared/rpc";
import type { NodeInputs, NodeOutputs } from "../shared/node-api";
import type { RemoteAwaitTarget } from "./orchestration-await-group";
import type { RemoteConnectionCredentials } from "./remote-access";
import { isValidPeerSessionId, remoteSessionId } from "./remote-transcript-projection";
import { WorkerDoc } from "./orchestration-state";
import { acceptsChild } from "./rewound-delivery";

export type RemoteAssignment = {
  node: string;
  requestId: string;
  parentId: number;
  parentAssignment?: TaskId<string>;
  prompt?: string;
  session?: string;
  assignmentId?: string;
  grantId?: string;
};

export const assignmentKey = (node: string, requestId: string) => JSON.stringify([node, requestId]);

export class RemoteChildTracking {
  constructor(
    private readonly services: {
      harness: Harness;
      changes: EventEmitter;
      assignments: Map<string, RemoteAssignment>;
      inFlightLaunches: Set<string>;
      connection: (node: string) => RemoteConnectionCredentials;
      connectionGrant: (node: string) => string | undefined;
      receipts: (
        connection: RemoteConnectionCredentials,
        input: NodeInputs["node.assignment.sessions"],
        options: { signal?: AbortSignal },
      ) => Promise<NodeOutputs["node.assignment.sessions"]>;
      persist: (write: () => Promise<void>) => Promise<void>;
      saveAssignments: () => Promise<void>;
      follow: (node: string, session: string) => void;
    },
  ) {}

  async recordChild(
    parentId: ConversationId,
    parentAssignment: TaskId<string>,
    child: RemoteAwaitTarget,
    ctx: Context,
  ) {
    await this.services.harness.commit(async (tx) => {
      if (!(await acceptsChild(tx, parentId, parentAssignment))) return;
      const parent = (await tx.doc(WorkerDoc, parentId)).completion!;
      if (parent.stoppedChildren?.includes(`${child.node}:${child.assignmentId}`)) return;
      parent.children ??= {};
      const existing = parent.children[child.sessionId];
      if (
        typeof existing === "object" &&
        Number(existing.assignmentId) >= Number(child.assignmentId)
      )
        return;
      parent.children[child.sessionId] = child;
    }, ctx);
  }
  async reconcileChildren(
    parentId: ConversationId,
    owner: TaskId<string>,
    ctx: Context,
    signal?: AbortSignal,
    refreshOnError = false,
  ): Promise<"resolved" | "pending" | "offline"> {
    const byNode = new Map<string, RemoteAssignment[]>();
    for (const item of this.services.assignments.values()) {
      if (
        item.parentId !== parentId ||
        item.parentAssignment !== owner ||
        (item.session !== undefined && item.assignmentId !== undefined)
      )
        continue;
      const grantId = this.services.connectionGrant(item.node);
      if (!grantId || item.grantId !== grantId) continue;
      const list = byNode.get(item.node) ?? [];
      list.push(item);
      byNode.set(item.node, list);
    }
    if (!byNode.size) return "resolved";
    const effective = signal ?? ctx.abortSignal;
    let state: "resolved" | "pending" | "offline" = "resolved";
    for (const [node, items] of byNode) {
      try {
        const stillPending = await this.recoverSessions(node, effective, items, true, ctx, true);
        if (stillPending && state === "resolved") state = "pending";
      } catch (error) {
        if (effective?.aborted) throw error;
        if (
          error instanceof RpcError &&
          ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "UPGRADE_REQUIRED"].includes(error.code)
        )
          continue;
        if (refreshOnError) this.services.changes.emit("catalog-refresh", node);
        state = "offline";
      }
    }
    return state;
  }
  async waitForChildren(
    parentId: ConversationId,
    owner: TaskId<string>,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<void> {
    let dirty = true;
    let wake: (() => void) | undefined;
    const changed = () => {
      dirty = true;
      wake?.();
    };
    const aborted = () => wake?.();
    this.services.changes.on("catalog", changed);
    signal.addEventListener("abort", aborted);
    try {
      for (;;) {
        signal.throwIfAborted();
        dirty = false;
        if (!(await this.services.harness.commit((tx) => acceptsChild(tx, parentId, owner), ctx)))
          return;
        const status = await this.reconcileChildren(parentId, owner, ctx, signal, true);
        if (status === "resolved") return;
        if (!dirty) {
          await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const done = () => {
              if (timer) clearTimeout(timer);
              wake = undefined;
              resolve();
            };
            wake = done;
            if (status === "pending") timer = setTimeout(done, 100);
          });
        }
      }
    } finally {
      this.services.changes.off("catalog", changed);
      signal.removeEventListener("abort", aborted);
    }
  }
  async recoverSessions(
    node: string,
    signal?: AbortSignal,
    candidates?: RemoteAssignment[],
    startFollow = false,
    ctx: Context = context,
    pruneMissing = false,
  ): Promise<boolean> {
    const connection = this.services.connection(node);
    const pending =
      candidates ??
      [...this.services.assignments.values()].filter(
        (item) =>
          item.node === node &&
          item.grantId === connection.grantId &&
          (item.session === undefined ||
            (item.parentAssignment !== undefined && item.assignmentId === undefined)),
      );
    if (!pending.length) return false;
    const receipts = await this.services.receipts(
      connection,
      {
        requestIds: pending.map((assignment) => assignment.requestId),
      },
      { signal },
    );
    let stillPending = false;
    const resolved: Array<{
      assignment: RemoteAssignment;
      sessionId: string;
      assignmentId: string;
    }> = [];
    for (const assignment of pending) {
      const key = assignmentKey(assignment.node, assignment.requestId);
      const receipt = receipts[assignment.requestId];
      if (
        receipt === "pending" ||
        (receipt === undefined && this.services.inFlightLaunches.has(key))
      ) {
        stillPending = true;
        continue;
      }
      if (
        !receipt ||
        !isValidPeerSessionId(receipt.sessionId) ||
        !isValidPeerSessionId(receipt.assignmentId)
      )
        continue;
      if (assignment.parentAssignment !== undefined) {
        await this.recordChild(
          assignment.parentId as ConversationId,
          assignment.parentAssignment,
          {
            node,
            sessionId: remoteSessionId(node, receipt.sessionId),
            assignmentId: receipt.assignmentId,
            originRequestId: assignment.requestId,
            owned: true,
          },
          ctx,
        );
      }
      resolved.push({
        assignment,
        sessionId: receipt.sessionId,
        assignmentId: receipt.assignmentId,
      });
    }
    await this.services.persist(async () => {
      let mutated = false;
      for (const assignment of pending) {
        const key = assignmentKey(assignment.node, assignment.requestId);
        const receipt = receipts[assignment.requestId];
        if (receipt === "pending") continue;
        if (receipt === undefined) {
          if (pruneMissing && !this.services.inFlightLaunches.has(key)) {
            this.services.assignments.delete(key);
            mutated = true;
          }
          continue;
        }
        if (receipt === null) {
          this.services.assignments.delete(key);
          mutated = true;
          continue;
        }
        if (!isValidPeerSessionId(receipt.sessionId) || !isValidPeerSessionId(receipt.assignmentId))
          continue;
        assignment.session = receipt.sessionId;
        assignment.assignmentId = receipt.assignmentId;
        mutated = true;
      }
      if (mutated) await this.services.saveAssignments();
    });
    if (startFollow) for (const { sessionId } of resolved) this.services.follow(node, sessionId);
    return stillPending;
  }
}
