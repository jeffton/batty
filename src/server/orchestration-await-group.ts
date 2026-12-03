import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  defineTask,
  InboxDoc,
  LiveDoc,
  type ConversationId,
  type SubmissionRecord,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { ArchivedWorker, DeliveryRecord } from "./orchestration-history";
import { OrchestrationDoc, WorkerDoc, type OrchestrationServices } from "./orchestration-state";
import type { WorkerCommandContext } from "./orchestration-workers";
import { describePresentation, type MessagePresentation } from "./message-presentation";
import { encodeRuntimeNotice } from "./runtime-notices";
import { remoteResultKey } from "./remote-await";
import type { NodeOutputs } from "../shared/node-api";

export type RemoteAwaitTarget = {
  node: string;
  assignmentId: string;
  sessionId: string;
  owned: boolean;
  settled?: NodeOutputs["node.assignment"];
};

type AwaitTarget =
  | RemoteAwaitTarget
  | {
      sessionId: string;
      assignmentId: TaskId<string>;
      owned: boolean;
    };

type AwaitResult = {
  status: string;
  text?: string;
  presentation?: MessagePresentation;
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
    : `batty-report:${target.assignmentId}`;
}

function groupKey(parentId: ConversationId, owner: TaskId | undefined, targets: AwaitTarget[]) {
  return `await-group:${JSON.stringify([
    parentId,
    owner ?? null,
    targets.map((target) => reportKey(target, parentId)).sort(),
  ])}`;
}

async function reserveResults(
  tx: Tx,
  targets: AwaitTarget[],
  parentId: ConversationId,
  joinedBy: TaskId,
  reports: (SubmissionRecord | undefined)[],
) {
  const withdrawn = new Set(
    reports.flatMap((report) => (report?.status === "queued" ? [report.id] : [])),
  );
  for (const target of targets) {
    if (!target.owned) continue;
    const key = "node" in target ? reportKey(target, parentId) : String(target.assignmentId);
    (await tx.doc(DeliveryRecord, key, {})).join ??= joinedBy;
  }
  if (!withdrawn.size) return;
  const inbox = await tx.doc(InboxDoc, parentId);
  inbox.items = inbox.items.filter((item) => !withdrawn.has(item.id));
  for (const id of withdrawn) tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
}

export function createAwaitGroup(services: OrchestrationServices) {
  async function results(
    targets: AwaitTarget[],
    api: Pick<WorkerCommandContext, "waitForTask" | "snapshot">,
    ctx: Context,
    waitRemote?: (target: RemoteAwaitTarget) => Promise<AwaitResult>,
  ) {
    const settled: AwaitResult[] = await Promise.all(
      targets.map(async (target) => {
        if ("node" in target) return target.settled ?? waitRemote!(target);
        const {
          state: { outcome },
        } = await api.waitForTask(target.assignmentId, ctx);
        const presentation = (await api.snapshot(DeliveryRecord, String(target.assignmentId), ctx))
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
      }),
    );
    return {
      text: settled
        .map(({ status, text, presentation }, index) =>
          `Subagent ${status}. Session ID: ${targets[index]!.sessionId}\n\n${describePresentation(text ?? "", presentation)}`.trimEnd(),
        )
        .join("\n\n"),
      presentation: {
        sentFiles: [
          ...new Map(
            settled.flatMap(({ presentation }) =>
              (presentation?.sentFiles ?? []).map((file) => [file.id, file] as const),
            ),
          ).values(),
        ],
        sites: settled.flatMap(({ presentation }) => presentation?.sites ?? []),
      },
    };
  }

  const AwaitGroup = defineTask<
    { parentId: ConversationId; targets: AwaitTarget[]; owner?: TaskId<string> },
    { phase: "wait" },
    null
  >({
    name: "batty.await-group",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, ctx) => {
        const { parentId, targets, owner } = task.input;
        const { text, presentation } = await results(targets, runtime, ctx, async (target) => {
          const key = target.sessionId;
          const cached = (await runtime.snapshot(AwaitGroupResults, task.id, ctx))?.remote[key];
          if (cached) return cached;
          const result = await services.remoteWorkers!.waitForAssignment(target, runtime.signal);
          await runtime.commit(async (tx) => {
            (await tx.doc(AwaitGroupResults, task.id)).remote[key] = result;
          }, ctx);
          return result;
        });
        const parent = (await runtime.conversation(parentId, ctx))!;
        await runtime.commit(async (tx) => {
          const completion =
            owner === undefined ? undefined : (await tx.doc(WorkerDoc, parentId)).completion;
          if (owner === undefined || (completion?.owner === owner && !completion.retiring)) {
            const submission = await parent.admit(tx, {
              type: "input",
              content: encodeRuntimeNotice({
                kind: "subagent",
                text: `[subagent await group result]\n${text}`,
                data: {
                  runtimeNotice: { text: "Subagent group results", markdown: text },
                  runtimePresentation: presentation,
                },
              }),
              whenBusy: "steer",
              requestId: `batty-join-group:${task.id}`,
            });
            if (completion && !completion.inputs.includes(submission))
              completion.inputs.push(submission);
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      },
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  async function awaitGroup(sessionIds: string[], api: WorkerCommandContext, ctx: Context) {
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
      const remote = new Map(
        await Promise.all(
          ids
            .filter((id) => id.startsWith("remote:"))
            .map(async (id) => {
              if (!services.remoteWorkers) throw new Error("Remote instances are not configured");
              return [id, await services.remoteWorkers.awaitTarget(id, isMain, api, ctx)] as const;
            }),
        ),
      );
      await api.commit(async (tx) => {
        const receipt = await tx.doc(DeliveryRecord, receiptKey, {});
        if (receipt.awaitGroup) return;
        const current = await tx.doc(OrchestrationDoc);
        let waiting = false;
        const targets: AwaitTarget[] = [];
        for (const id of ids) {
          const peer = remote.get(id);
          if (peer) {
            targets.push(peer);
            waiting ||= peer.settled === undefined;
            continue;
          }
          const seed = local.get(id)!;
          const worker = current.workers[id] ?? (await tx.doc(ArchivedWorker, id, seed));
          const task = await tx.task(worker.active!);
          if (!task || !(await tx.conversation(worker.id)))
            throw new Error(`Subagent session ${id} not found`);
          waiting ||= task.state.status !== "terminal";
          targets.push({
            sessionId: id,
            assignmentId: worker.active!,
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
        const pending =
          previous && previous.state.status !== "terminal" && !previous.abortRequested;
        const joined =
          !pending && prior !== undefined
            ? await tx.submissionByRequest(parentId, `batty-join-group:${prior}`)
            : undefined;
        // A queued continuation is already durable; a cancelled reread must not replace it.
        let waiter = pending || joined?.status === "queued" ? prior : undefined;
        if (waiter === undefined) {
          const reports = await Promise.all(
            targets.map((target) =>
              target.owned
                ? tx.submissionByRequest(parentId, reportKey(target, parentId))
                : undefined,
            ),
          );
          if (waiting) {
            waiter = await tx.createTask(
              AwaitGroup,
              { parentId, targets, ...(completion ? { owner: completion.owner } : {}) },
              completion
                ? { ownership: { kind: "task", taskId: completion.owner } }
                : { ownership: { kind: "conversation" }, background: true },
            );
            cohort.groupWaiter = waiter;
            if (completion) completion.waits[`group:${waiter}`] = waiter;
          }
          await reserveResults(tx, targets, parentId, waiter ?? api.taskId, reports);
        }
        if (completion && waiter !== undefined) {
          current.joinParents ??= {};
          current.joinParents[String(parentId)] = (await tx.doc(LiveDoc, parentId)).run!.inputs[0]!;
        }
        receipt.awaitGroup = { targets, ...(waiter === undefined ? {} : { waiter }) };
      }, ctx);
      group = (await api.snapshot(DeliveryRecord, receiptKey, ctx))!.awaitGroup!;
    }
    if (group.waiter !== undefined)
      return {
        output: [
          {
            type: "text" as const,
            text: `Awaiting all subagents: ${group.targets.map((target) => target.sessionId).join(", ")}`,
          },
        ],
        control: { terminate: true as const },
      };
    const { text, presentation } = await results(group.targets, api, ctx);
    return {
      output: [{ type: "text" as const, text }],
      details: { presentation } as unknown as JsonValue,
    };
  }

  return { AwaitGroup, awaitGroup };
}
