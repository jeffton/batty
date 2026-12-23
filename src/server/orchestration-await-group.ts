import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineTask,
  InboxDoc,
  LiveDoc,
  type ConversationId,
  type SubmissionId,
  type TaskId,
  type RunningTask,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import { ArchivedWorker, DeliveryRecord } from "./orchestration-history";
import {
  OrchestrationDoc,
  WorkerDoc,
  type DeliveryInput,
  type OrchestrationServices,
} from "./orchestration-state";
import type { WorkerCommandContext } from "./orchestration-workers";
import {
  localResultKey,
  stageWorkerResults,
  workerResultNotice,
  workerResultReceipt,
  type WorkerResult,
} from "./orchestration-result";
import { remoteResultKey } from "./remote-await";
import { acceptsChild } from "./rewound-delivery";
import type { NodeOutputs } from "../shared/node-api";

export type RemoteAwaitTarget = {
  node: string;
  assignmentId: string;
  sessionId: string;
  owned: boolean;
  originRequestId?: string;
  settled?: NodeOutputs["node.assignment"];
};

type AwaitTarget =
  | RemoteAwaitTarget
  | {
      sessionId: string;
      assignmentId: TaskId<string>;
      owned: boolean;
    };

export type AwaitGroupRecord = {
  targets: AwaitTarget[];
  waiter?: TaskId<null>;
};

export const AwaitGroupResults = defineDoc<{
  remote: Record<string, NodeOutputs["node.assignment"]>;
}>({
  kind: "batty.await-group-results",
  checkpointWhen: () => false,
  scope: "task",
  version: 1,
  initial: () => ({ remote: {} }),
});

function reportKey(target: AwaitTarget, parentId: ConversationId) {
  return "node" in target
    ? remoteResultKey(target.node, target.assignmentId, parentId)
    : localResultKey(target.assignmentId);
}

export async function unfinishedChildren(tx: Tx, parentId: ConversationId) {
  const { completion } = await tx.doc(WorkerDoc, parentId);
  if (!completion?.children || !(await acceptsChild(tx, parentId, completion.owner))) return [];
  const pending: string[] = [];
  for (const [id, child] of Object.entries(completion.children)) {
    if (typeof child === "number") {
      const delivery = await tx.task(child);
      if (!delivery || delivery.state.status === "terminal") continue;
    }
    const requestId =
      typeof child === "number" ? localResultKey(child) : reportKey(child, parentId);
    const { join } = await tx.doc(
      DeliveryRecord,
      typeof child === "number" ? String(child) : requestId,
      {},
    );
    if (
      join !== undefined &&
      Object.values(completion.waits).some((waiter) => waiter === join) &&
      (await tx.task(join))?.state.status !== "terminal"
    )
      continue;
    if (!(await workerResultReceipt(tx, parentId, requestId)).committed) pending.push(id);
  }
  return pending;
}

function resultSource(
  target: AwaitTarget,
  result: WorkerResult & { originRequestId?: string },
  waiter: TaskId,
) {
  if (!("node" in target)) return target.assignmentId;
  // A cached peer result without launch metadata belongs to the explicit
  // await that requested it, not to whichever assignment is currently live.
  return target.originRequestId ?? result.originRequestId ?? waiter;
}

function groupKey(parentId: ConversationId, owner: TaskId | undefined, targets: AwaitTarget[]) {
  return `await-group:${JSON.stringify([
    parentId,
    owner ?? null,
    targets.map((target) => reportKey(target, parentId)).sort(),
  ])}`;
}

type AwaitWake = { phase: "wake"; submissions: SubmissionId[]; owner?: TaskId<string> };
type AwaitState = { phase: "wait" } | AwaitWake;

async function wakeResults<I extends { parentId: ConversationId }>(
  task: RunningTask<I, AwaitWake, null>,
  runtime: TaskRuntime<I, AwaitState, null, object>,
  ctx: Context,
) {
  const { parentId } = task.input;
  const parent = (await runtime.conversation(parentId, ctx))!;
  const { submissions, owner } = task.state.checkpoint;
  for (;;) {
    let active: TaskId | undefined;
    await runtime.commit(async (tx) => {
      if (owner !== undefined) {
        const { completion } = await tx.doc(WorkerDoc, parentId);
        if (completion?.owner !== owner || completion.retiring)
          return { status: "terminal", outcome: { status: "completed", result: null } };
      }
      const receipts = await Promise.all(submissions.map((id) => tx.submission(id)));
      if (receipts.some((receipt) => receipt?.status === "queued")) {
        const live = await tx.doc(LiveDoc, parentId);
        if (live.run) {
          active = live.run.taskId;
          return;
        }
        // Admission cannot follow the table writes that staged this batch.
        await parent.admit(tx, {
          type: "continue",
          requestId: `batty-await-wake:${task.id}`,
        });
      }
      return { status: "terminal", outcome: { status: "completed", result: null } };
    }, ctx);
    if (active === undefined) return;
    await runtime.waitForTask(active, ctx);
  }
}

export function createAwaitGroup(services: OrchestrationServices) {
  async function localResult(
    assignmentId: TaskId<string>,
    api: Pick<WorkerCommandContext, "waitForTask" | "snapshot">,
    ctx: Context,
  ): Promise<WorkerResult> {
    const {
      state: { outcome },
    } = await api.waitForTask(assignmentId, ctx);
    const presentation = (await api.snapshot(DeliveryRecord, String(assignmentId), ctx))
      ?.presentation;
    const text =
      typeof outcome.result === "string"
        ? outcome.result
        : outcome.status === "failed" || outcome.status === "faulted"
          ? outcome.error.message
          : outcome.status === "orphaned"
            ? outcome.reason
            : undefined;
    return { status: outcome.status, text, presentation };
  }

  const AwaitGroup = defineTask<
    { parentId: ConversationId; targets: AwaitTarget[]; owner?: TaskId<string> },
    AwaitState,
    null
  >({
    name: "batty.await-group",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, ctx) => {
        const { parentId, targets, owner } = task.input;
        const results = await Promise.all(
          targets.map(async (target) => {
            if (!("node" in target)) {
              if (
                (
                  (await runtime.getTask(target.assignmentId, ctx))?.input as
                    | DeliveryInput
                    | undefined
                )?.runId
              ) {
                await runtime.waitForTask(target.assignmentId, ctx);
                return undefined;
              }
              return localResult(target.assignmentId, runtime, ctx);
            }
            if (target.settled) return target.settled;
            const key = target.sessionId;
            const cached = (await runtime.snapshot(AwaitGroupResults, task.id, ctx))?.remote[key];
            if (cached) return cached;
            const result = await services.remoteWorkers!.waitForAssignment(target, runtime.signal);
            await runtime.commit(async (tx) => {
              (await tx.doc(AwaitGroupResults, task.id)).remote[key] = result;
            }, ctx);
            return result;
          }),
        );
        await runtime.commit(async (tx) => {
          const completion =
            owner === undefined ? undefined : (await tx.doc(WorkerDoc, parentId)).completion;
          if (owner !== undefined && (completion?.owner !== owner || completion.retiring))
            return { status: "terminal", outcome: { status: "completed", result: null } };
          const submissions = await stageWorkerResults(
            tx,
            parentId,
            targets.flatMap((target, i) => {
              const result = results[i];
              return result
                ? [
                    {
                      source: resultSource(target, result, task.id),
                      requestId: reportKey(target, parentId),
                      content: workerResultNotice(target.sessionId, target.assignmentId, result),
                    },
                  ]
                : [];
            }),
          );
          if (completion)
            for (const id of submissions)
              if (!completion.inputs.includes(id)) completion.inputs.push(id);
          return {
            status: "running",
            checkpoint: { phase: "wake", submissions, ...(owner ? { owner } : {}) },
          };
        }, ctx);
      },
      wake: wakeResults,
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  // Persisted single-worker waits can survive an upgrade. Their continuation uses the same result receipt.
  const AwaitChild = defineTask<
    { target: TaskId<string>; workerId: string; parentId: ConversationId },
    AwaitState,
    null
  >({
    name: "batty.await-child",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, ctx) => {
        const { target, workerId, parentId } = task.input;
        const result = await localResult(target, runtime, ctx);
        await runtime.commit(async (tx) => {
          const { completion } = await tx.doc(WorkerDoc, parentId);
          const receipt = await tx.doc(DeliveryRecord, String(target), {});
          if (
            !completion ||
            completion.retiring ||
            receipt.joinConsumed ||
            completion.waits[String(target)] !== task.id
          )
            return { status: "terminal", outcome: { status: "completed", result: null } };
          const submissions = await stageWorkerResults(tx, parentId, [
            {
              requestId: localResultKey(target),
              content: workerResultNotice(workerId, target, result),
            },
          ]);
          completion.inputs.push(...submissions);
          return {
            status: "running",
            checkpoint: { phase: "wake", submissions, owner: completion.owner },
          };
        }, ctx);
      },
      wake: wakeResults,
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  async function awaitGroup(
    sessionIds: string[],
    api: WorkerCommandContext,
    ctx: Context,
    single = false,
  ) {
    const receiptKey = String(api.taskId);
    let group = (await api.snapshot(DeliveryRecord, receiptKey, ctx))?.awaitGroup;
    if (!group) {
      const ids = [...new Set(sessionIds)];
      const state = (await api.snapshot(OrchestrationDoc, ctx))!;
      const isMain = api.conversationId === state.mainId;
      const local = new Map(
        await Promise.all(
          ids
            .filter((id) => !id.startsWith("remote:"))
            .map(async (id) => {
              const worker = state.workers[id] ?? (await api.snapshot(ArchivedWorker, id, ctx));
              if (worker?.active === undefined) throw new Error(`Subagent session ${id} not found`);
              if (!isMain && worker.parentId !== api.conversationId)
                throw new Error(`Await requires a child of this session: ${id}`);
              return [id, worker] as const;
            }),
        ),
      );
      const cron = (
        await Promise.all(
          [...local].map(async ([id, worker]) =>
            (await services.workerMetadata(worker.id, ctx))?.isCron
              ? ([id, worker] as const)
              : undefined,
          ),
        )
      ).find((entry) => entry !== undefined);
      if (cron) {
        if (!single) throw new Error("sessionIds can only await subagents, not cron runs");
        const [id, worker] = cron;
        const assignment = await api.memo("batty.await-cron", worker.active!, ctx);
        const running = (await api.getTask(assignment, ctx))?.state.status !== "terminal";
        return {
          output: [
            {
              type: "text" as const,
              text: `${running ? "Awaiting subagent" : "Subagent finished"}. Session ID: ${id}`,
            },
          ],
          ...(running ? { control: { terminate: true as const } } : {}),
        };
      }
      const children = isMain
        ? undefined
        : (await api.snapshot(WorkerDoc, api.conversationId, ctx))?.completion?.children;
      const remote = new Map(
        await Promise.all(
          ids
            .filter((id) => id.startsWith("remote:"))
            .map(async (id) => {
              if (!services.remoteWorkers) throw new Error("Remote instances are not configured");
              const child = children?.[id];
              if (typeof child === "object") return [id, child] as const;
              return [id, await services.remoteWorkers.awaitTarget(id, isMain, api, ctx)] as const;
            }),
        ),
      );
      await api.commit(async (tx) => {
        const receipt = await tx.doc(DeliveryRecord, receiptKey, {});
        if (receipt.awaitGroup) return;
        const current = await tx.doc(OrchestrationDoc);
        const targets: AwaitTarget[] = [];
        for (const id of ids) {
          const peer = remote.get(id);
          if (peer) {
            targets.push(peer);
            continue;
          }
          const seed = local.get(id)!;
          const worker = current.workers[id] ?? (await tx.doc(ArchivedWorker, id, seed));
          const child = children?.[id];
          const assignmentId = typeof child === "number" ? child : worker.active!;
          if (!(await tx.task(assignmentId)) || !(await tx.conversation(worker.id)))
            throw new Error(`Subagent session ${id} not found`);
          targets.push({
            sessionId: id,
            assignmentId,
            owned: worker.parentId === api.conversationId,
          });
        }
        const parentId = api.conversationId;
        const completion = isMain ? undefined : (await tx.doc(WorkerDoc, parentId)).completion;
        if (!isMain && (!completion || completion.retiring))
          throw new Error("Cannot await while the assignment is stopping");
        const cohort = await tx.doc(
          DeliveryRecord,
          groupKey(parentId, completion?.owner, targets),
          {},
        );
        const prior = cohort.groupWaiter;
        const previous = prior === undefined ? undefined : await tx.task(prior);
        const previousGroup =
          prior === undefined
            ? undefined
            : await tx.submissionByRequest(parentId, `batty-join-group:${prior}`);
        const inbox = await tx.doc(InboxDoc, parentId);
        const reports = await Promise.all(
          targets.map(async (target) => ({
            target,
            ...(await workerResultReceipt(tx, parentId, reportKey(target, parentId))),
          })),
        );
        let waiter: TaskId<null> | undefined;
        if (
          previousGroup?.entry === undefined &&
          previousGroup?.status !== "queued" &&
          reports.some((report) => !report.committed)
        ) {
          waiter =
            previous && previous.state.status !== "terminal" && !previous.abortRequested
              ? prior
              : undefined;
          if (waiter === undefined) {
            const held = new Set(
              reports.flatMap(({ committed, submission }) =>
                !committed && submission?.status === "queued" ? [submission.id] : [],
              ),
            );
            // Keep the original queued submission ID, but hold its inbox item until the barrier releases it.
            inbox.items = inbox.items.filter((item) => !held.has(item.id));
            const claims = await Promise.all(
              reports.flatMap(({ target, committed }) =>
                committed || !target.owned
                  ? []
                  : [
                      tx.doc(
                        DeliveryRecord,
                        "node" in target
                          ? reportKey(target, parentId)
                          : String(target.assignmentId),
                        {},
                      ),
                    ],
              ),
            );
            waiter = await tx.createTask(
              AwaitGroup,
              { parentId, targets, ...(completion ? { owner: completion.owner } : {}) },
              completion
                ? { ownership: { kind: "task", taskId: completion.owner } }
                : { ownership: { kind: "conversation" }, background: true },
            );
            for (const claim of claims) claim.join ??= waiter;
            cohort.groupWaiter = waiter;
            if (completion) completion.waits[`group:${waiter}`] = waiter;
          }
        }
        if (completion && waiter !== undefined) {
          current.joinParents ??= {};
          current.joinParents[String(parentId)] = (await tx.doc(LiveDoc, parentId)).run!.inputs[0]!;
        }
        receipt.awaitGroup = { targets, ...(waiter === undefined ? {} : { waiter }) };
      }, ctx);
      group = (await api.snapshot(DeliveryRecord, receiptKey, ctx))!.awaitGroup!;
    }
    const ids = group.targets.map((target) => target.sessionId);
    if (group.waiter !== undefined)
      return {
        output: [
          {
            type: "text" as const,
            text: single
              ? `Awaiting subagent. Session ID: ${ids[0]}`
              : `Awaiting all subagents: ${ids.join(", ")}`,
          },
        ],
        control: { terminate: true as const },
      };

    const statuses = await Promise.all(
      group.targets.map(async (target) => {
        const status =
          "node" in target
            ? (
                target.settled ??
                (await services.remoteWorkers!.waitForAssignment(target, ctx.abortSignal))
              ).status
            : (await api.waitForTask(target.assignmentId, ctx)).state.outcome.status;
        return `Subagent ${status}. Session ID: ${target.sessionId}`;
      }),
    );
    return { output: [{ type: "text" as const, text: statuses.join("\n") }] };
  }

  return { AwaitChild, AwaitGroup, awaitGroup };
}
