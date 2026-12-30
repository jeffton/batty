import {
  LiveDoc,
  GenerationTask,
  defineTask,
  hook,
  hookTask,
  type ConversationId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { applyReplyMonitorDecision, evaluateReplyMonitor } from "./agent-monitor.js";
import { decodeRuntimeNotice, encodeRuntimeNotice } from "./runtime-notices.js";
import { unfinishedChildren } from "./orchestration-await-group";
import type { PresentedAssistant } from "./message-presentation";
import { OrchestrationDoc, WorkerDoc, type OrchestrationServices } from "./orchestration-state.js";

function unfinishedChildrenNotice(sessionIds: string[]) {
  const awaitArgs =
    sessionIds.length === 1
      ? { action: "await", sessionId: sessionIds[0] }
      : { action: "await", sessionIds };
  return encodeRuntimeNotice({
    kind: "system",
    text: `[Batty: Final response rejected. You still have unfinished direct subagents. Use subagent await: subagent(${JSON.stringify(awaitArgs)}). Use their results before answering. Do not start them again.]`,
  });
}

export function createReconcileRemoteTask(services: OrchestrationServices) {
  return defineTask<
    { parentId: ConversationId; owner: TaskId<string> },
    { phase: "reconcile" },
    { continue?: string }
  >({
    name: "batty.reconcile-remote",
    version: 1,
    initial: () => ({ phase: "reconcile" }),
    phases: {
      reconcile: async (task, runtime, ctx) => {
        const { parentId, owner } = task.input;
        const signal = ctx.abortSignal
          ? AbortSignal.any([runtime.signal, ctx.abortSignal])
          : runtime.signal;
        if (services.remoteWorkers?.waitForChildren)
          await services.remoteWorkers.waitForChildren(parentId, owner, signal, ctx);
        signal.throwIfAborted();
        const sessionIds = await services.harness.commit(async (tx) => {
          const completion = (await tx.doc(WorkerDoc, parentId)).completion;
          if (completion?.owner !== owner) return [];
          return unfinishedChildren(tx, parentId);
        }, ctx);
        const evaluation = !sessionIds.length
          ? await evaluateReplyMonitor(services, parentId, owner, signal, ctx)
          : undefined;
        await runtime.commit(async (tx) => {
          if (evaluation) {
            await applyReplyMonitorDecision(
              tx,
              services,
              parentId,
              owner,
              evaluation,
              runtime.now(),
            );
          }
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: sessionIds.length ? { continue: unfinishedChildrenNotice(sessionIds) } : {},
            },
          };
        }, ctx);
      },
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });
}

export function orchestrationHooks(
  services: OrchestrationServices,
  ReconcileRemote: ReturnType<typeof createReconcileRemoteTask>,
) {
  return [
    hook(GenerationTask, {
      beforeRequest: (request) => ({
        messages: request.messages.map((message) => {
          const notice = message.role === "user" && decodeRuntimeNotice(message.content);
          return notice && message.role === "user"
            ? {
                ...message,
                content: Array.isArray(message.content)
                  ? [{ type: "text" as const, text: notice.text }, ...message.content.slice(1)]
                  : notice.text,
              }
            : message;
        }),
      }),
    }),
    hook(GenerationTask, {
      beforeRequest: async (_request, api, ctx) => {
        await services.harness.commit(async (tx) => {
          const completion = (await tx.doc(WorkerDoc, api.conversationId)).completion;
          if (!completion) return;
          const live = await tx.doc(LiveDoc, api.conversationId);
          for (const id of live.run?.inputs ?? [])
            if (!completion.inputs.includes(id)) completion.inputs.push(id);
        }, ctx);
      },
      onYield: async (answer: PresentedAssistant, api, ctx) => {
        if (
          api.conversationId === services.main.id ||
          answer.stopReason !== "stop" ||
          /refusal|sensitive|incomplete|content_filter|safety|prohibited|blocklist|spii|recitation|blocked|guardrail/i.test(
            answer.rawStopReason ?? "",
          ) ||
          !(
            answer.content.some((part) => part.type === "text" && part.text.trim()) ||
            answer.battyPresentation?.sentFiles?.length ||
            answer.battyPresentation?.sites?.length
          )
        )
          return;
        const completion = (await services.harness.snapshot(WorkerDoc, api.conversationId, ctx))
          ?.completion;
        if (completion && !completion.retiring && services.remoteWorkers?.reconcileChildren) {
          const state = await services.remoteWorkers.reconcileChildren(
            api.conversationId,
            completion.owner,
            ctx,
          );
          if (state !== "resolved") {
            const live = await services.harness.snapshot(LiveDoc, api.conversationId, ctx);
            if (live?.run?.taskId !== api.taskId || live.generation?.refusal) return;
            return {
              kind: "tasks",
              tasks: [
                hookTask(ReconcileRemote, {
                  parentId: api.conversationId,
                  owner: completion.owner,
                }),
              ],
            };
          }
        }
        const sessionIds = await services.harness.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, api.conversationId);
          if (live.run?.taskId !== api.taskId || live.generation?.refusal) return [];
          return unfinishedChildren(tx, api.conversationId);
        }, ctx);
        if (!sessionIds.length) return;
        return {
          kind: "continue",
          continue: unfinishedChildrenNotice(sessionIds),
        };
      },
      afterResponse: async (message, api, ctx) => {
        if (message.stopReason === "stop" || message.stopReason === "length") {
          await services.main.commit(async (tx) => {
            const doc = await tx.doc(OrchestrationDoc);
            if (doc.joinParents) delete doc.joinParents[String(api.conversationId)];
          }, ctx);
        }
      },
    }),
  ];
}
