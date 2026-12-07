import { encodeWorkerNotice } from "./worker-files.js";
import {
  archiveCronRun,
  archiveWorker,
  removeCompletedOneShot,
} from "./orchestration-lifecycle.js";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";

import {
  AssistantEntry,
  AgentDoc,
  LiveDoc,
  InboxDoc,
  configure,
  defineTask,
  type PhaseHandler,
  type TaskRuntime,
  type ConversationId,
  type TaskId,
  type SubmissionId,
  type SettledSubmissionRecord,
} from "@earendil-works/pi-durable";

import { NO_REPLY_SENTINEL } from "../shared/agent-notification.js";
import { readAttachmentText } from "@/shared/message-attachments";
import type { CronResultSource } from "@/shared/types";
import { presentInputNotice } from "./worker-message-attachments";

import {
  buildCronRuntimeNotice,
  buildSubagentRuntimeNotice,
  encodeRuntimeNotice,
  type RuntimeNotice,
} from "./runtime-notices.js";

import {
  describePresentation,
  selectMessageAttachments,
  type MessagePresentation,
  type PresentedAssistant,
} from "./message-presentation.js";

import { DeliveryRecord } from "./orchestration-history";
import { localResultKey, workerResultNotice } from "./orchestration-result";

import {
  OrchestrationDoc,
  WorkerDoc,
  type DeliveryInput,
  type OrchestrationServices,
} from "./orchestration-state.js";

import { workerTools } from "./orchestration-worker-config.js";

// Deliveries admitted before runtime notices retain their original assignment.
function deliveryNotice(input: DeliveryInput): RuntimeNotice {
  if (input.notice) return input.notice;
  if (!input.runId) return buildSubagentRuntimeNotice(0, input.prompt);
  const marker = /^<batty-cron-context>(.*?)<\/batty-cron-context>\n/s.exec(input.prompt);
  return {
    ...buildCronRuntimeNotice({
      scheduleLabel: "persisted scheduled run",
      prompt: marker ? input.prompt.slice(marker[0].length) : input.prompt,
    }),
    ...(marker ? { data: { cron: JSON.parse(marker[1]!) } } : {}),
  };
}

function submissionEnd(submission: SettledSubmissionRecord) {
  return submission.status === "done" && submission.type === "input"
    ? submission.answer
    : (submission.entry ?? 0);
}

type DeliveryState =
  | { phase: "order" }
  | { phase: "deliver"; retryAt?: number }
  | {
      phase: "report";
      text: string;
      send: boolean;
      failed: boolean;
      presentation?: MessagePresentation;
    };

export function createDeliveryTask(services: OrchestrationServices) {
  const retireAssignment = async (
    childId: ConversationId,
    owner: TaskId<string>,
    runtime: TaskRuntime<DeliveryInput, DeliveryState, string, object>,
    ctx: Context,
  ) => {
    let waits: TaskId<null>[] | undefined;
    await runtime.commit(async (tx) => {
      const completion = (await tx.doc(WorkerDoc, childId)).completion;
      if (completion?.owner !== owner) return;
      // Close admission on the same mutation line used by await and steering.
      completion.retiring = true;
      waits = Object.values(completion.waits);
    }, ctx);
    if (!waits) return;
    // Stop only join watchers, not the child deliveries they observe.
    for (const waiter of waits) {
      await services.harness.abortTask(waiter, ctx);
      await services.harness.waitForTask(waiter, ctx);
    }
    const withdraw = async () => {
      let owned = false;
      await runtime.commit(async (tx) => {
        if ((await tx.doc(WorkerDoc, childId)).completion?.owner !== owner) return;
        owned = true;
        const inbox = await tx.doc(InboxDoc, childId);
        for (const item of inbox.items)
          tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
        inbox.items = [];
      }, ctx);
      return owned;
    };
    if (!(await withdraw())) return;
    const live = await runtime.snapshot(LiveDoc, childId, ctx);
    if (live?.run) {
      await services.harness.abortTask(live.run.taskId, ctx);
      await services.harness.waitForTask(live.run.taskId, ctx);
    }
    await withdraw();
    await runtime.commit(async (tx) => {
      const metadata = await tx.doc(WorkerDoc, childId);
      if (metadata.completion?.owner !== owner) return;
      delete metadata.completion;
      const doc = await tx.doc(OrchestrationDoc);
      if (doc.joinParents) delete doc.joinParents[String(childId)];
    }, ctx);
  };
  type DeliverPhase = PhaseHandler<
    DeliveryInput,
    Extract<DeliveryState, { phase: "deliver" }>,
    DeliveryState,
    string,
    object
  >;
  const reportDeliveryFailure =
    (deliver: DeliverPhase): DeliverPhase =>
    async (task, runtime, ctx) => {
      try {
        await deliver(task, runtime, ctx);
      } catch (error) {
        ctx.abortSignal?.throwIfAborted();
        try {
          await retireAssignment(task.input.childId, task.id, runtime, ctx);
          await runtime.commit(
            () => ({
              status: "running",
              checkpoint: {
                phase: "report",
                text: `Task ${task.input.workerId} failed during delivery: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
                send: task.input.report,
                failed: true,
              },
            }),
            ctx,
          );
        } catch (reportError) {
          ctx.abortSignal?.throwIfAborted();
          throw new AggregateError(
            [error, reportError],
            `Delivery failed: ${String(error)}; failure reporting failed: ${String(reportError)}`,
            { cause: error },
          );
        }
      }
    };
  const Delivery = defineTask<DeliveryInput, DeliveryState, string>({
    name: "batty.delivery",
    version: 1,
    initial: () => ({ phase: "order" }),
    phases: {
      order: async (task, runtime, ctx) => {
        await runtime.commit(
          () =>
            task.input.previous === undefined
              ? { status: "running", checkpoint: { phase: "deliver" } }
              : {
                  status: "waiting",
                  checkpoint: { phase: "deliver" },
                  on: [task.input.previous],
                  policy: "allSettled",
                },
          ctx,
        );
      },
      deliver: reportDeliveryFailure(async (task, runtime, ctx) => {
        if (
          task.state.checkpoint.retryAt !== undefined &&
          task.state.checkpoint.retryAt > runtime.now()
        ) {
          await runtime.sleepUntil(task.state.checkpoint.retryAt, task.state.checkpoint, ctx);
          return;
        }
        // A delivery can fault after admitting its prompt while its generation
        // keeps running. A later resume must retire that orphan, not inherit its
        // completion or attribute the old generation to the new assignment.
        const prior = (await runtime.snapshot(WorkerDoc, task.input.childId, ctx))?.completion;
        if (prior && prior.owner !== task.id) {
          const owner = await runtime.getTask(prior.owner, ctx);
          if (owner?.state.status !== "terminal")
            throw new Error(`Subagent assignment ${prior.owner} is still running`);
          await retireAssignment(task.input.childId, prior.owner, runtime, ctx);
        }
        let submissionId: SubmissionId | undefined;
        let admitted = false;
        const childAgent = await (await services.harness.conversation(
          task.input.childId,
          ctx,
        ))!.agent(ctx);
        await runtime.commit(async (tx) => {
          const existing = await tx.submissionByRequest(
            task.input.childId,
            `batty-deliver:${task.id}`,
          );
          admitted = existing !== undefined;
          const metadata = await tx.doc(WorkerDoc, task.input.childId);
          if (!existing && task.input.change) {
            await configure(tx, task.input.childId, task.input.change);
            if (task.input.workspaceId) {
              if (metadata.workspaceId !== task.input.workspaceId) {
                delete metadata.latestReport;
                delete metadata.latestResultAssignment;
              }
              (await tx.doc(OrchestrationDoc)).workers[task.input.workerId]!.workspaceId =
                task.input.workspaceId;
              (await tx.doc(WorkerDoc, task.input.childId)).workspaceId = task.input.workspaceId;
              (await tx.doc(AgentDoc, task.input.childId)).tools = workerTools(childAgent);
            }
          }
        }, ctx);
        if (services.prepareAgent && !admitted) {
          const child = (await services.harness.conversation(task.input.childId, ctx))!;
          const agent = await child.agent(ctx);
          const prepared = await services.prepareAgent(agent.cwd!, agent, ctx);
          await runtime.commit(async (tx) => {
            const existing = await tx.submissionByRequest(
              task.input.childId,
              `batty-deliver:${task.id}`,
            );
            if (!existing) await configure(tx, task.input.childId, prepared);
          }, ctx);
        }
        const child = (await runtime.conversation(task.input.childId, ctx))!;
        const content = admitted ? undefined : await prepareInput();
        await runtime.commit(async (tx) => {
          // Open the assignment only when its original prompt is admitted. A
          // steering request during preparation must never start a bare turn.
          const metadata = await tx.doc(WorkerDoc, task.input.childId);
          metadata.completion ??= { owner: task.id, inputs: [], waits: {} };
          const requestId = `batty-deliver:${task.id}`;
          const existing = await tx.submissionByRequest(task.input.childId, requestId);
          submissionId =
            existing?.id ??
            (await child.admit(tx, {
              type: "input",
              content: content!,
              requestId,
              whenBusy: "followUp",
            }));
          if (!metadata.completion.inputs.includes(submissionId))
            metadata.completion.inputs.push(submissionId);
        }, ctx);
        async function prepareInput() {
          let notice = deliveryNotice(task.input);
          if (task.input.runId) {
            const parsed = readAttachmentText(notice.text);
            const presentation = await selectMessageAttachments(parsed, (selection) =>
              services.resolvePresentation(task.input.childId, selection),
            );
            notice = presentInputNotice({ ...notice, text: parsed.text }, presentation);
          }
          return encodeWorkerNotice(notice, task.input.files ?? []);
        }
        const original = await (await services.harness.submission(submissionId!, ctx))!.wait(ctx);
        let settled = original;
        // An await tool ends only the model turn, not this assignment. Join
        // receipts and every admitted continuation must settle before reporting.
        // These waits belong to Delivery, leaving the conversation steerable.
        const completion = (await runtime.snapshot(WorkerDoc, task.input.childId, ctx))!
          .completion!;
        for (const wait of Object.values(completion.waits)) await runtime.waitForTask(wait, ctx);
        for (const id of completion.inputs) {
          const candidate = await (await services.harness.submission(id, ctx))!.wait(ctx);
          // Registration can race steering admission. Transcript order, not
          // bookkeeping insertion order, identifies the final answer.
          if (submissionEnd(candidate) >= submissionEnd(settled)) settled = candidate;
        }
        await runtime.commit(async (tx) => {
          const metadata = await tx.doc(WorkerDoc, task.input.childId);
          const live = await tx.doc(LiveDoc, task.input.childId);
          // Admission and assignment completion share the mutation line. A
          // final boundary can start a queued steering run before its first
          // request hook executes; register those inputs here as well.
          for (const id of live.run?.inputs ?? [])
            if (!metadata.completion!.inputs.includes(id)) metadata.completion!.inputs.push(id);
          if (live.run || JSON.stringify(metadata.completion) !== JSON.stringify(completion))
            return {
              status: "running",
              checkpoint: { phase: "deliver", retryAt: runtime.now() + 1 },
            };
          delete metadata.completion;
          const state = await tx.doc(OrchestrationDoc);
          const worker = state.workers[task.input.workerId];
          let text: string;
          let presentation: MessagePresentation | undefined;
          let send = task.input.report;
          const failed = settled.status === "unanswered";
          if (settled.status === "done" && settled.type === "input") {
            const entry = await tx.entry(AssistantEntry, settled.answer);
            const message = entry?.model?.[0] as PresentedAssistant | undefined;
            presentation = message?.battyPresentation;
            text =
              message?.role === "assistant"
                ? message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n\n")
                : "";
            if (task.input.report) {
              send = !worker!.reported.includes(settled.answer);
              if (send) worker!.reported.push(settled.answer);
            }
          } else {
            text = `Task ${task.input.workerId} failed: ${settled.status === "unanswered" ? settled.reason : settled.status}`;
            if (settled.status === "unanswered" && settled.detail !== undefined)
              text += `\n${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}`;
          }
          return {
            status: "running",
            checkpoint: {
              phase: "report",
              text: text || "(no output)",
              send,
              failed,
              ...(presentation ? { presentation } : {}),
            },
          };
        }, ctx);
      }),
      report: async (task, runtime, ctx) => {
        const { text, send, failed, presentation } = task.state.checkpoint;
        const state = await runtime.snapshot(OrchestrationDoc, ctx);
        // Suppress only successful cron reports, before creating any main input or notice.
        // Keep the task result and run history intact, including for already-checkpointed reports.
        const silentCron = task.input.runId && !failed && text.trim() === NO_REPLY_SENTINEL;
        if (
          send &&
          !silentCron &&
          (task.input.runId ||
            !(await runtime.snapshot(DeliveryRecord, String(task.id), ctx))?.join)
        ) {
          const targetId = task.input.runId
            ? task.input.mainId
            : state!.workers[task.input.workerId]!.parentId;
          const target = (await runtime.conversation(targetId, ctx))!;
          const run = task.input.runId ? state!.runs[task.input.runId]! : undefined;
          const cron: CronResultSource | undefined = run && {
            sessionId: run.sessionId,
            runId: run.id,
            jobId: run.jobId,
            ...(run.job ? { title: run.job.title } : {}),
          };
          const sourceLine = cron
            ? `Cron job${cron.title ? `: ${JSON.stringify(cron.title)}` : ""} (job ID: ${cron.jobId}, run ID: ${cron.runId}, session ID: ${cron.sessionId})`
            : undefined;
          const content = cron
            ? encodeRuntimeNotice({
                kind: "cron",
                text: [
                  `[cron ${cron.sessionId} result]`,
                  sourceLine,
                  task.input.delivery === "direct"
                    ? "delivery=direct — scheduled run failed; no direct result was delivered to the user. This is an internal failure report; the main assistant is responsible for handling it."
                    : "delivery=assistant — internal result, not delivered to the user. The main assistant is responsible for delivering the requested output.",
                  describePresentation(text, presentation),
                ].join("\n"),
                data: {
                  ...(presentation ? { runtimePresentation: presentation } : {}),
                  runtimeNotice: {
                    text: cron.title ? `Cron: ${cron.title}` : `Cron ${task.input.workerId} result`,
                    markdown: text,
                  },
                  cron: {
                    ...cron,
                    delivery: task.input.delivery ?? "assistant",
                    deliveredToUser: false,
                  },
                },
              })
            : workerResultNotice(
                task.input.workerId,
                task.id,
                { status: failed ? "failed" : "completed", text, presentation },
                task.input.prompt,
              );
          const requestId = localResultKey(task.id);
          // Helpers completing during a parent tool round must arbitrate report
          // admission with join registration on the same transaction line.
          if (!task.input.runId) {
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(OrchestrationDoc);
              if ((await tx.doc(DeliveryRecord, String(task.id), {})).join !== undefined) return;
              if (await tx.submissionByRequest(targetId, requestId)) return;
              const live = await tx.doc(LiveDoc, targetId);
              if (!live.run) {
                await target.admit(tx, {
                  type: "input",
                  content,
                  whenBusy: "steer",
                  onAbort: "keep",
                  requestId,
                });
                return;
              }
              const submission = await tx.createSubmission({
                conversationId: targetId,
                type: "input",
                status: "queued",
                requestId,
              });
              (await tx.doc(InboxDoc, targetId)).items.push({
                id: submission.id,
                mode:
                  doc.joinParents?.[String(targetId)] === live.run.inputs[0] ? "followUp" : "steer",
                content,
                onAbort: "keep",
              });
            }, ctx);
          } else if (cron && task.input.delivery === "direct" && !failed) {
            // Append without submit: even passive submissions wake a busy conversation.
            // The receipt and entry commit together, making retries duplicate-free.
            await runtime.commit(async (tx) => {
              const receipt = await tx.doc(DeliveryRecord, String(task.id), {});
              if (receipt.directDelivered) return;
              await tx.appendEntry(targetId, {
                kind: "batty.cron-result",
                model: [
                  {
                    // Do not split an unfinished assistant tool-result group.
                    role: "user",
                    content: encodeRuntimeNotice({
                      kind: "cron",
                      text: [
                        `[cron ${cron.sessionId} completed output]`,
                        sourceLine,
                        "delivery=direct — already delivered to the user; do not redeliver. The output and attachments are retained as context.",
                        text,
                        "This output and its attachments are already visible to the user. Do not resend attachments from this output.",
                      ].join("\n"),
                      data: {
                        directDelivery: { text },
                        ...(presentation ? { runtimePresentation: presentation } : {}),
                        cron: {
                          ...cron,
                          delivery: "direct",
                          deliveredToUser: true,
                        },
                      },
                    }),
                    timestamp: runtime.now(),
                  },
                ],
                data: { cron: { ...cron } },
              });
              receipt.directDelivered = true;
            }, ctx);
          } else {
            await target.submit({ type: "input", content, whenBusy: "followUp", requestId }, ctx);
          }
        }
        await runtime.commit(async (tx) => {
          if (presentation) {
            (await tx.doc(DeliveryRecord, String(task.id), {})).presentation =
              presentation as MessagePresentation & Record<string, JsonValue>;
          }
          if (task.input.runId) {
            const doc = await tx.doc(OrchestrationDoc);
            const run = doc.runs[task.input.runId]!;
            run.status = failed ? "failed" : "completed";
            run.finishedAt = runtime.now();
            run.output = text;
            removeCompletedOneShot(doc.jobs, run);
            await archiveCronRun(tx, doc.runs, run);
          }
          const metadata = await tx.doc(WorkerDoc, task.input.childId);
          metadata.latestResultAssignment = task.id;
          if (metadata.completion?.owner === task.id) delete metadata.completion;
          const doc = await tx.doc(OrchestrationDoc);
          if (doc.joinParents) delete doc.joinParents[String(task.input.childId)];
          await archiveWorker(tx, task.input.workerId, task.id);
          if (task.input.remoteAssignment) {
            await tx.appendEntry(task.input.childId, {
              kind: "batty.remote-result",
              data: {
                assignment: task.input.remoteAssignment,
                assignmentId: String(task.id),
                text,
                failed,
                status: failed ? "failed" : "completed",
                ...(presentation
                  ? {
                      presentation: presentation as MessagePresentation & Record<string, JsonValue>,
                    }
                  : {}),
              },
            });
          }
          return {
            status: "terminal",
            outcome: failed
              ? { status: "failed", error: { message: text }, result: text }
              : { status: "completed", result: text },
          };
        }, ctx);
      },
    },
    abort: async (task, runtime, ctx) => {
      await retireAssignment(task.input.childId, task.id, runtime, ctx);
      const record = await services.harness.commit(
        (tx) => tx.submissionByRequest(task.input.childId, `batty-deliver:${task.id}`),
        ctx,
      );
      if (record && record.status === "queued")
        await (await services.harness.submission(record.id, ctx))!.abort(ctx);
      if (record) {
        const live = await runtime.snapshot(LiveDoc, task.input.childId, ctx);
        const completion = (await runtime.snapshot(WorkerDoc, task.input.childId, ctx))?.completion;
        if (live?.run && (completion?.owner === task.id || live.run.inputs.includes(record.id))) {
          await services.harness.abortTask(live.run.taskId, ctx);
          await services.harness.waitForTask(live.run.taskId, ctx);
        }
      }
      await runtime.commit(async (tx) => {
        if (task.input.runId) {
          const doc = await tx.doc(OrchestrationDoc);
          const run = doc.runs[task.input.runId]!;
          run.status = "aborted";
          run.finishedAt = runtime.now();
          await archiveCronRun(tx, doc.runs, run);
        }
        const metadata = await tx.doc(WorkerDoc, task.input.childId);
        if (metadata.completion?.owner === task.id) delete metadata.completion;
        const doc = await tx.doc(OrchestrationDoc);
        if (doc.joinParents) delete doc.joinParents[String(task.input.childId)];
        await archiveWorker(tx, task.input.workerId, task.id);
        if (task.input.remoteAssignment)
          await tx.appendEntry(task.input.childId, {
            kind: "batty.remote-result",
            data: {
              assignment: task.input.remoteAssignment,
              assignmentId: String(task.id),
              text: "Stopped.",
              failed: true,
              status: "aborted",
            },
          });
        return { status: "terminal", outcome: { status: "aborted", result: "Stopped." } };
      }, ctx);
    },
  });
  return Delivery;
}
