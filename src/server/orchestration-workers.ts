import {
  encodeWorkerNotice,
  snapshotWorkerFiles,
  type WorkerFileSource,
  type WorkerInputFile,
} from "./worker-files.js";
import { modelChange } from "./orchestration-worker-config.js";
import { ANTIGRAVITY } from "./antigravity-effort";
import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";

import { Type } from "typebox";
import {
  AgentDoc,
  configure,
  defineTask,
  defineTool,
  type Agent,
  type AgentChange,
  type ConversationId,
  type Cursor,
  type TaskId,
  type Tx,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";

import type { WorkspaceInfo } from "../shared/types.js";

import {
  buildSubagentRuntimeNotice,
  buildSubagentSteeringRuntimeNotice,
  STEERING_REQUEST_PREFIX,
  encodeRuntimeNotice,
} from "./runtime-notices.js";

import {
  describePresentation,
  selectMessageAttachments,
  type AttachmentSelection,
} from "./message-presentation.js";
import { readAttachmentText } from "@/shared/message-attachments";
import { presentInputNotice, selectWorkerInput } from "./worker-message-attachments";

import { submitProgress } from "./rewound-delivery";
import { ArchivedWorker, DeliveryRecord, progressReportKey } from "./orchestration-history";

import {
  OrchestrationDoc,
  WorkerDoc,
  type DeliveryInput,
  type RunChange,
  type OrchestrationServices,
  type AuthenticatedSteeringPeer,
} from "./orchestration-state.js";
import type { createDeliveryTask } from "./orchestration-delivery.js";
import { createAwaitGroup } from "./orchestration-await-group";
import { parseRemoteSession, remoteSessionId } from "./remote-transcript-projection";

export type WorkerCommand = AttachmentSelection & {
  action:
    | "run"
    | "await"
    | "queue"
    | "resume"
    | "steer"
    | "stop"
    | "report"
    | "list"
    | "inspect"
    | "workspaces"
    | "models";
  nodeId?: string;
  sessionId?: string;
  sessionIds?: string[];
  limit?: number;
  cursor?: string;
  status?: "running" | "all";
  prompt?: string;
  model?: string;
  modelPrefix?: string;
  effort?: string;
  workspaceId?: string;
  files?: WorkerFileSource[];
};

/** The same lifecycle service is called by model tools and authenticated node commands. */
export type WorkerCommandContext = Pick<
  ToolExecutionApi,
  | "taskId"
  | "conversationId"
  | "agent"
  | "snapshot"
  | "commit"
  | "memo"
  | "getTask"
  | "waitForTask"
  | "conversation"
  | "details"
> & {
  remoteAssignment?: { grantId: string; requestId: string };
  inputFiles?: WorkerInputFile[];
  steeringPeer?: AuthenticatedSteeringPeer;
};

export interface WorkerCatalogQuery {
  ids?: string[];
  grantId?: string;
  latestEntryId: (id: ConversationId) => Promise<number | undefined>;
}

function missingWorker(id: string) {
  return Object.assign(
    new Error(`Subagent session ${id} not found. Start a new subagent instead.`),
    { statusCode: 404 },
  );
}

function reply(text: string) {
  return { output: [{ type: "text" as const, text }] };
}

export function createWorkers(
  services: OrchestrationServices,
  Delivery: ReturnType<typeof createDeliveryTask>,
) {
  const { AwaitChild, AwaitGroup, awaitGroup } = createAwaitGroup(services);
  async function captureStop(workerId: string, ctx: Context) {
    if (!(await services.harness.conversation(Number(workerId) as ConversationId, ctx)))
      return undefined;
    const state = (await services.harness.snapshot(OrchestrationDoc, ctx))!;
    const worker =
      state.workers[workerId] ?? (await services.harness.snapshot(ArchivedWorker, workerId, ctx));
    if (!worker) return undefined;
    const candidates = [
      ...new Set([
        ...Object.values(state.calls)
          .filter((call) => call.workerId === workerId)
          .map((call) => call.taskId),
        ...(worker.active === undefined ? [] : [worker.active]),
      ]),
    ];
    const targets: TaskId<string>[] = [];
    for (const id of candidates)
      if ((await services.harness.getTask(id, ctx))?.state.status !== "terminal") targets.push(id);
    return { targets };
  }

  async function applyStop(
    stop: NonNullable<Awaited<ReturnType<typeof captureStop>>>,
    ctx: Context,
    waitForCompletion = true,
  ) {
    for (const target of [...stop.targets].reverse()) await services.harness.abortTask(target, ctx);
    if (waitForCompletion)
      for (const target of stop.targets) await services.harness.waitForTask(target, ctx);
  }

  async function stopWorker(workerId: string, ctx: Context) {
    const stop = await captureStop(workerId, ctx);
    if (!stop) throw missingWorker(workerId);
    await applyStop(stop, ctx);
  }

  const Anchor = defineTask<null, { phase: "done" }, null>({
    name: "batty.worker-anchor",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: async (_, runtime, ctx) => {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          ctx,
        );
      },
    },
    abort: async (_, runtime, ctx) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });
  const createWorker = async (
    tx: Tx,
    owner: TaskId,
    parentId: ConversationId,
    ws: Pick<WorkspaceInfo, "id" | "path">,
    prompt: string,
    parentAgent: Agent,
    change: AgentChange,
  ) => {
    const ownership = { kind: "task" as const, taskId: owner };
    const child = await tx.createConversation({ ownership });
    // Anchor ownership is concurrency metadata, not an implicit source of agent settings.
    await configure(tx, child.id, {
      model: parentAgent.model ?? null,
      thinkingLevel: parentAgent.thinkingLevel,
      extensions: parentAgent.extensions,
      instructions: parentAgent.instructions ?? null,
      ...change,
      cwd: ws.path,
    });
    // Copy the parent's policy rather than freezing whichever MCP tools happened to be connected.
    const parent = await tx.doc(AgentDoc, parentId);
    const agent = await tx.doc(AgentDoc, child.id);
    for (const key of ["tools", "modelTools"] as const) {
      if (parent[key] === undefined) delete agent[key];
      else Object.assign(agent, { [key]: copyJson(parent[key]) });
    }
    const metadata = await tx.doc(WorkerDoc, child.id);
    metadata.workspaceId = ws.id;
    metadata.parentId = parentId;
    metadata.isSubagent = true;
    const state = await tx.doc(OrchestrationDoc);
    state.workers[String(child.id)] = {
      id: child.id,
      parentId,
      workspaceId: ws.id,
      prompt,
      reported: [],
    };
    return child.id;
  };
  const queryWorkers = async (
    args: WorkerCommand,
    api: Pick<WorkerCommandContext, "snapshot" | "commit" | "remoteAssignment">,
    ctx: Context,
    catalog?: WorkerCatalogQuery,
  ) => {
    const state = await api.snapshot(OrchestrationDoc, ctx);
    if (args.action === "inspect" && !args.sessionId) throw new Error("inspect requires sessionId");
    const cursor = args.cursor ? (JSON.parse(args.cursor) as Cursor) : undefined;
    const history = args.status === "all";
    const page =
      args.action === "list" && history && !catalog?.ids
        ? await api.commit(
            (tx) => tx.scanConversations({ order: "descending" }, args.limit ?? 50, cursor),
            ctx,
          )
        : undefined;
    const ids =
      catalog?.ids ??
      (args.action !== "list"
        ? [args.sessionId!]
        : page
          ? page.items.map((item) => String(item.id))
          : Object.keys(state?.workers ?? {})
              .filter((id) => cursor?.after === undefined || Number(id) < Number(cursor.after))
              .sort((a, b) => Number(b) - Number(a)));
    // ArchivedWorker is a seeded Pi document family: discover existing records
    // without creating new ones, then read the current registration in the commit.
    const seeds = new Map<string, NonNullable<typeof state>["workers"][string]>();
    for (const id of ids) {
      const candidate = state?.workers[id] ?? (await api.snapshot(ArchivedWorker, id, ctx));
      if (candidate) seeds.set(id, candidate);
    }
    const local = await api.commit(async (tx) => {
      const state = await tx.doc(OrchestrationDoc);
      const findWorker = async (id: string) => {
        if (!(await tx.conversation(Number(id) as ConversationId))) return undefined;
        const seed = seeds.get(id);
        return state.workers[id] ?? (seed ? await tx.doc(ArchivedWorker, id, seed) : undefined);
      };
      const summary = async (candidate: NonNullable<typeof state>["workers"][string]) => {
        const task = candidate.active === undefined ? undefined : await tx.task(candidate.active);
        const origin =
          catalog?.grantId && task && task.state.status !== "terminal"
            ? (task.input as Pick<DeliveryInput, "remoteAssignment">).remoteAssignment
            : undefined;
        return {
          sessionId: String(candidate.id),
          workspaceId: candidate.workspaceId,
          parentId: String(candidate.parentId),
          ...(candidate.active === undefined ? {} : { assignmentId: String(candidate.active) }),
          ...(origin && origin.grantId === catalog?.grantId
            ? { originRequestId: origin.requestId }
            : {}),
          status:
            task?.state.status === "terminal"
              ? task.state.outcome.status
              : task
                ? "running"
                : "idle",
          ...(candidate.startedAtMs === undefined ? {} : { startedAtMs: candidate.startedAtMs }),
          ...(task?.state.status === "terminal"
            ? {
                terminalCursor: String(
                  (await (catalog
                    ? catalog.latestEntryId(candidate.id)
                    : tx.latestEntryId(candidate.id))) ?? 0,
                ),
              }
            : {}),
        };
      };
      if (args.action === "list") {
        const workers = [];
        for (const id of ids) {
          const candidate = await findWorker(id);
          if (
            !candidate ||
            (args.workspaceId !== undefined && candidate.workspaceId !== args.workspaceId)
          )
            continue;
          const item = await summary(candidate);
          if (history || item.status === "running") workers.push(item);
          if (!history && workers.length > (args.limit ?? 50)) break;
        }
        const limit = args.limit ?? 50;
        const next = history
          ? page?.next
          : workers.length > limit
            ? { after: Number(workers[limit - 1]!.sessionId), order: "descending" }
            : undefined;
        return reply(
          JSON.stringify({
            workers: workers.slice(0, limit),
            ...(next ? { nextCursor: JSON.stringify(next) } : {}),
          }),
        );
      }
      if (!args.sessionId) throw new Error("inspect requires sessionId");
      const candidate = await findWorker(args.sessionId);
      if (!candidate) throw missingWorker(args.sessionId);
      const status = await summary(candidate);
      const task = candidate.active === undefined ? undefined : await tx.task(candidate.active);
      const metadata = (await tx.doc(WorkerDoc, candidate.id))!;
      const latest = metadata.latestReport;
      const resultAssignment =
        metadata.latestResultAssignment ??
        (task?.state.status === "terminal" &&
        (task.state.outcome.status === "completed" || task.state.outcome.status === "failed")
          ? candidate.active
          : undefined);
      const completed =
        resultAssignment === undefined ? undefined : await tx.task(resultAssignment);
      const result =
        completed?.state.status === "terminal" &&
        typeof completed.state.outcome.result === "string" &&
        (!latest || Number(resultAssignment) >= Number(latest.assignmentId))
          ? {
              kind: "result",
              assignmentId: String(resultAssignment),
              text: completed.state.outcome.result as string,
              presentation:
                (await tx.doc(DeliveryRecord, String(resultAssignment), {})).presentation ?? {},
            }
          : latest
            ? {
                kind: "report",
                assignmentId: String(latest.assignmentId),
                text: latest.text,
                presentation: latest.presentation,
              }
            : undefined;
      // Inspection discovers references; it does not produce attachment effects.
      return {
        ...reply(
          JSON.stringify({
            ...status,
            ...(task?.state.status === "terminal" && task.state.outcome.status === "faulted"
              ? { error: task.state.outcome.error.message }
              : {}),
            ...(result
              ? {
                  latest: {
                    kind: result.kind,
                    assignmentId: result.assignmentId,
                    text: api.remoteAssignment
                      ? result.text.slice(0, 16_000)
                      : describePresentation(result.text.slice(0, 16_000), result.presentation),
                    truncated: result.text.length > 16_000,
                  },
                }
              : {}),
          }),
        ),
        details: result
          ? {
              presentation: JSON.parse(JSON.stringify(result.presentation ?? {})) as JsonValue,
            }
          : {},
      };
    }, ctx);
    return local;
  };
  const workerTool = {
    name: "subagent",
    description: [
      "Run, await, queue, resume, steer, or stop workers. Start independent workers before awaiting them. Await one with sessionId or all with sessionIds in one call; workers can await only direct children.",
      "workspaces lists local and paired nodes, workspaces, and defaults. models lists available model IDs and thinking levels for one installation (omit nodeId for local). Use nodeId to start remotely. inspect reads the latest report or result without joining.",
      "Send input files on run, queue, resume, or steer as files: [{path: '…'}] or [{ref: 'file:…'}]. Limit: 32 files, 100 MiB total.",
      "Workers use report with prompt to update their parent without ending the assignment. Set artifactRefs to explicitly attach file: or site: artifacts to that report. Ordinary commentary stays local. Only files cross installations.",
    ].join(" "),
    replay: "safe" as const,
    parameters: Type.Object({
      action: Type.Union(
        (
          [
            "run",
            "await",
            "queue",
            "resume",
            "steer",
            "stop",
            "report",
            "list",
            "inspect",
            "workspaces",
            "models",
          ] as const
        ).map((value) => Type.Literal(value)),
      ),
      nodeId: Type.Optional(
        Type.String({
          description:
            "Remote installation ID from workspaces. Omit for local execution and model discovery; remote session IDs already identify the node.",
        }),
      ),
      sessionId: Type.Optional(Type.String()),
      sessionIds: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          description:
            "Await only: resume once all listed local or remote sessions finish. Omit sessionId.",
        }),
      ),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      cursor: Type.Optional(Type.String()),
      status: Type.Optional(
        Type.Union([Type.Literal("running"), Type.Literal("all")], {
          description:
            "list defaults to running workers; all includes paginated history, newest first.",
        }),
      ),
      files: Type.Optional(
        Type.Array(
          Type.Union([
            Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
            Type.Object({ ref: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
          ]),
          {
            minItems: 1,
            maxItems: 32,
            description: "Input files for run, queue, resume, or steer.",
          },
        ),
      ),
      artifactRefs: Type.Optional(
        Type.Array(Type.String(), {
          description: "Artifact refs (file: or site:) attached to a worker report for its parent.",
        }),
      ),
      browserId: Type.Optional(Type.String()),
      prompt: Type.Optional(Type.String()),
      model: Type.Optional(
        Type.String({
          description: "Exact provider-qualified ID from the models action.",
        }),
      ),
      modelPrefix: Type.Optional(
        Type.String({
          description:
            "Models only: narrow results by provider-qualified ID prefix, e.g. openai-codex/.",
        }),
      ),
      effort: Type.Optional(
        Type.String({
          description:
            "Select a supported effort from the model's thinkingLevels. New workers default to medium when supported. Queue or resume without a model or effort keeps the worker's setting.",
        }),
      ),
      workspaceId: Type.Optional(Type.String()),
    }),
    execute: async (args: WorkerCommand, api: WorkerCommandContext, ctx: Context) => {
      if (
        (args.artifactRefs !== undefined || args.browserId !== undefined) &&
        args.action !== "report"
      )
        throw new Error("artifactRefs and browserId are supported only on report");
      if (args.files !== undefined && !["run", "queue", "resume", "steer"].includes(args.action))
        throw new Error("files are supported only on run, queue, resume and steer");
      if (args.modelPrefix !== undefined && args.action !== "models")
        throw new Error("modelPrefix is supported only on models");
      const registry = (await api.snapshot(OrchestrationDoc, ctx))!;
      if (api.conversationId !== registry.mainId) {
        const callerId = String(api.conversationId);
        const caller =
          registry.workers[callerId] ?? (await api.snapshot(ArchivedWorker, callerId, ctx));
        if (!caller || !(await api.conversation(api.conversationId, ctx)))
          throw new Error("Subagent tools require main or an assigned worker");
      }
      if (args.sessionIds !== undefined) {
        if (
          args.action !== "await" ||
          args.sessionId !== undefined ||
          args.nodeId !== undefined ||
          api.remoteAssignment
        )
          throw new Error("sessionIds is supported only on await, without sessionId or nodeId");
        return awaitGroup(args.sessionIds, api, ctx);
      }
      if (args.action === "workspaces" || args.action === "models") {
        if (api.remoteAssignment && args.nodeId)
          throw new Error("Node commands cannot re-export remote workers");
        if (args.action === "workspaces")
          return reply(
            JSON.stringify(
              (await services.remoteWorkers?.workspaces(args.nodeId, !api.remoteAssignment)) ?? [],
            ),
          );
        if (!services.remoteWorkers) throw new Error("Model discovery is not configured");
        return reply(
          JSON.stringify(await services.remoteWorkers.models(args.nodeId, args.modelPrefix)),
        );
      }
      if (args.action === "await" && !api.remoteAssignment) {
        if (!args.sessionId) throw new Error("await requires sessionId");
        const remote = parseRemoteSession(args.sessionId);
        if (remote && args.nodeId && remote.node !== args.nodeId)
          throw new Error("Mismatched remote node");
        const sessionId = args.nodeId
          ? remoteSessionId(args.nodeId, remote?.session ?? args.sessionId)
          : args.sessionId;
        return awaitGroup([sessionId], api, ctx, true);
      }
      const forPeer = Boolean(args.nodeId || args.sessionId?.startsWith("remote:"));
      const resolve = (selection: AttachmentSelection) =>
        services.resolvePresentation(api.conversationId, selection);
      const selected = await selectWorkerInput(
        args,
        resolve,
        forPeer,
        Boolean(api.remoteAssignment),
      );
      args = selected.args;
      if (forPeer) {
        if (api.remoteAssignment) throw new Error("Node commands cannot re-export remote workers");
        if (!services.remoteWorkers) throw new Error("Remote instances are not configured");
        return services.remoteWorkers.command(args, api, ctx);
      }
      if (args.action === "run" && args.sessionId !== undefined)
        throw new Error(
          "run creates a new subagent; omit sessionId. Use queue or resume for an existing session",
        );
      if (["await", "queue", "resume", "steer", "stop"].includes(args.action) && !args.sessionId)
        throw new Error(`${args.action} requires sessionId`);
      if (args.action === "report") {
        if (args.sessionId !== undefined)
          throw new Error("Report targets the actual parent; omit sessionId");
        if (!args.prompt?.trim()) throw new Error("report requires prompt");
        const metadata = await services.workerMetadata(api.conversationId, ctx);
        if (!metadata?.isSubagent || metadata.parentId === undefined || !metadata.completion)
          throw new Error("Only an assigned subagent can report to its parent");
        const parentId = metadata.parentId;
        const parsed = readAttachmentText(args.prompt);
        const prompt = parsed.text;
        const assignmentId = metadata.completion.owner;
        const receiptKey = progressReportKey(api.taskId);
        const saved = await api.snapshot(DeliveryRecord, receiptKey, ctx);
        const assignment = await api.getTask(assignmentId, ctx);
        const { remoteAssignment: remote, parentAssignment } =
          (assignment?.input as DeliveryInput | undefined) ?? {};
        let content = saved?.progressContent;
        if (content === undefined) {
          const presentation = await selectMessageAttachments(
            {
              ...parsed,
              selections: [
                { artifactRefs: args.artifactRefs, browserId: args.browserId },
                ...parsed.selections,
              ],
            },
            resolve,
          );
          content = await api.commit(async (tx) => {
            const receipt = await tx.doc(DeliveryRecord, receiptKey, {});
            if (receipt.progressContent !== undefined) return receipt.progressContent;
            const worker = await tx.doc(WorkerDoc, api.conversationId);
            const outcome = {
              assignmentId,
              text: prompt,
              presentation: presentation as typeof presentation & Record<string, JsonValue>,
            };
            if (!worker.latestReport || Number(worker.latestReport.taskId) <= Number(api.taskId))
              worker.latestReport = { ...outcome, taskId: api.taskId };
            if (remote) {
              await tx.appendEntry(api.conversationId, {
                kind: "batty.remote-report",
                data: { ...outcome, assignment: remote, assignmentId: String(assignmentId) },
              });
            }
            receipt.progressContent = encodeRuntimeNotice({
              kind: "subagent",
              text: `[subagent ${api.conversationId} report]\n${describePresentation(prompt, presentation)}`,
              data: {
                runtimePresentation: presentation,
                runtimeNotice: {
                  text: `Subagent ${api.conversationId} report`,
                  markdown: prompt,
                },
                subagent: { sessionId: String(api.conversationId) },
              },
            });
            return receipt.progressContent;
          }, ctx);
        }
        if (remote)
          return reply(
            `Reported to remote parent. Session ID: ${api.conversationId}. Work may continue.`,
          );
        const parent = (await api.conversation(parentId, ctx))!;
        await api.commit(
          (tx) =>
            submitProgress(
              tx,
              parent,
              assignmentId,
              `batty-progress:${api.taskId}`,
              content,
              prompt,
              parentAssignment,
            ),
          ctx,
        );
        return reply(`Reported to parent. Session ID: ${api.conversationId}. Work may continue.`);
      }
      if (args.action === "list" || args.action === "inspect") {
        if (args.action !== "list" || api.remoteAssignment || !services.remoteWorkers)
          return queryWorkers(args, api, ctx);
        const cursor = args.cursor
          ? (JSON.parse(args.cursor) as {
              source: "local" | "remote";
              local?: string;
              after?: string;
            })
          : { source: "local" as const };
        const limit = args.limit ?? 50;
        const local =
          cursor.source === "local"
            ? (JSON.parse(
                (await queryWorkers({ ...args, cursor: cursor.local }, api, ctx)).output[0]!.text,
              ) as { workers: unknown[]; nextCursor?: string })
            : { workers: [] as unknown[] };
        if (local.nextCursor)
          return reply(
            JSON.stringify({
              workers: local.workers,
              nextCursor: JSON.stringify({ source: "local", local: local.nextCursor }),
            }),
          );
        const remoteOrder = (left: { sessionId: string }, right: { sessionId: string }) =>
          right.sessionId.localeCompare(left.sessionId, "en", { numeric: true });
        const remotes = (
          services.remoteWorkers.list() as Array<{
            sessionId: string;
            workspaceId: string;
            status: string;
          }>
        )
          .filter(
            (worker) =>
              (args.status === "all" || worker.status === "running") &&
              (args.workspaceId === undefined || worker.workspaceId === args.workspaceId) &&
              (!cursor.after || remoteOrder(worker, { sessionId: cursor.after }) > 0),
          )
          .sort(remoteOrder);
        const page = remotes.slice(0, limit - local.workers.length);
        return reply(
          JSON.stringify({
            workers: [...local.workers, ...page],
            ...(page.length < remotes.length
              ? {
                  nextCursor: JSON.stringify({
                    source: "remote",
                    ...(page.length ? { after: page.at(-1)!.sessionId } : {}),
                  }),
                }
              : {}),
          }),
        );
      }
      const state = await api.snapshot(OrchestrationDoc, ctx);
      const existingCall = (await api.snapshot(DeliveryRecord, String(api.taskId), ctx))?.call;
      const workerId = existingCall?.workerId ?? args.sessionId;
      const worker = workerId
        ? (state?.workers[workerId] ?? (await api.snapshot(ArchivedWorker, workerId, ctx)))
        : undefined;
      if (args.action !== "run" && (!worker || !(await api.conversation(worker.id, ctx))))
        throw missingWorker(workerId!);
      if (args.action === "await") {
        const assignmentId = api.remoteAssignment
          ? await api.memo("batty.remote-await-target", worker!.active!, ctx)
          : worker!.active!;
        const assignment = await api.getTask(assignmentId, ctx);
        const origin = (assignment?.input as DeliveryInput | undefined)?.remoteAssignment;
        const pending = assignment !== undefined && assignment.state.status !== "terminal";
        return {
          ...reply(
            pending
              ? `Awaiting subagent. Session ID: ${workerId}`
              : `Subagent finished. Session ID: ${workerId}`,
          ),
          details: {
            assignmentId: String(assignmentId),
            ...(origin && origin.grantId === api.remoteAssignment?.grantId
              ? { originRequestId: origin.requestId }
              : {}),
          },
          ...(pending ? { control: { terminate: true as const } } : {}),
        };
      }
      if (args.action === "stop") {
        // Capture the whole current delivery chain, not only its queued tail.
        // The memo keeps a replay from stopping later resumed work.
        const stop = await api.memo("batty.stop", (await captureStop(workerId!, ctx))!, ctx);
        const stoppingSelf = worker!.id === api.conversationId;
        // A worker cannot join its own delivery while that delivery is waiting
        // for this tool round to exit. All targets are still marked for abort.
        await applyStop(stop, ctx, !stoppingSelf);
        return {
          ...reply(`${stoppingSelf ? "Stopping" : "Stopped"}. Session ID: ${workerId}`),
          ...(api.remoteAssignment
            ? {
                details: {
                  stoppedAssignmentIds: stop.targets.map(String),
                  originRequestId: api.remoteAssignment.requestId,
                },
              }
            : {}),
        };
      }
      if (!args.prompt?.trim()) throw new Error(`${args.action} requires prompt`);
      const files =
        api.inputFiles ??
        (args.files
          ? await snapshotWorkerFiles(
              services.fileStorage ??
                (() => {
                  throw new Error("Worker file storage is not configured");
                })(),
              args.files,
              api,
              ctx,
              services.resolveFileSource,
            )
          : []);
      if (args.action === "steer") {
        const content = await encodeWorkerNotice(
          presentInputNotice(
            buildSubagentSteeringRuntimeNotice(args.prompt),
            selected.presentation,
          ),
          files,
        );
        const child = (await api.conversation(worker!.id, ctx))!;
        await api.commit(async (tx) => {
          const requestId = STEERING_REQUEST_PREFIX + api.taskId;
          if (await tx.submissionByRequest(worker!.id, requestId)) return;
          const active = (await tx.doc(OrchestrationDoc)).workers[workerId!]?.active;
          const task = active === undefined ? undefined : await tx.task(active);
          const running = task !== undefined && task.state.status !== "terminal";
          const completion = (await tx.doc(WorkerDoc, worker!.id)).completion;
          if (
            running &&
            !completion &&
            !(await tx.submissionByRequest(worker!.id, `batty-deliver:${active}`))
          )
            throw new Error("Cannot steer a preparing subagent; use queue");
          // Delivery remains nonterminal while reporting a closed assignment.
          // Check its open completion and admit steering on the same mutation line.
          if (
            !running ||
            !completion ||
            completion.retiring ||
            (await tx.task(completion.owner))?.state.status === "terminal"
          )
            throw new Error("Cannot steer a finished subagent; use resume");
          await child.admit(tx, {
            type: "input",
            content,
            whenBusy: "steer",
            requestId,
          });
        }, ctx);
        return reply(`Steered. Session ID: ${workerId}`);
      }
      const ws = await services.workspace(
        args.workspaceId ?? worker?.workspaceId,
        api.conversationId,
      );
      const inherited = await api.agent(ctx);
      const current =
        worker && (args.model !== undefined || args.effort !== undefined)
          ? await (await services.harness.conversation(worker.id, ctx))?.agent(ctx)
          : undefined;
      const previousModel = current?.model ?? inherited.model;
      let change = modelChange(args.model, args.effort, previousModel?.provider);
      const chosen = change.model ?? previousModel;
      if (
        !existingCall &&
        (args.model !== undefined || args.effort !== undefined) &&
        chosen?.provider === ANTIGRAVITY
      )
        await services.validateAntigravityModel?.(`${ANTIGRAVITY}/${chosen.modelId}`, args.effort);
      if (
        !existingCall &&
        args.action === "run" &&
        args.effort === undefined &&
        chosen &&
        (await services.workerThinkingLevels?.(chosen))?.includes("medium")
      )
        change = { ...change, ...modelChange(undefined, "medium", chosen.provider) };
      const admit = () =>
        api.commit(async (tx) => {
          const doc = await tx.doc(OrchestrationDoc);
          const call = await tx.doc(DeliveryRecord, String(api.taskId), {});
          const prior = call.call;
          if (args.sessionId && !(await tx.conversation(Number(args.sessionId) as ConversationId)))
            throw missingWorker(args.sessionId);
          if (prior) return { ...prior };
          if (args.sessionId && !doc.workers[args.sessionId]) {
            doc.workers[args.sessionId] = {
              ...(await tx.doc(ArchivedWorker, args.sessionId, worker!)),
            };
          }
          const currentWorker = args.sessionId ? doc.workers[args.sessionId] : undefined;
          const currentTask =
            currentWorker?.active === undefined ? undefined : await tx.task(currentWorker.active);
          const currentlyRunning =
            currentTask !== undefined && currentTask.state.status !== "terminal";
          if (args.action === "resume" && currentlyRunning)
            throw new Error("Subagent is running; use queue or steer");
          if (args.action === "queue" && !currentlyRunning)
            throw new Error("Subagent is finished; use resume");
          let child = currentWorker?.id;
          if (child === undefined) {
            const owner = await tx.createTask(Anchor, null, {
              ownership: { kind: "conversation" },
              background: true,
            });
            child = await createWorker(
              tx,
              owner,
              api.conversationId,
              ws,
              args.prompt!,
              inherited,
              change,
            );
          }
          const id = String(child);
          const parent =
            doc.workers[id]!.parentId === api.conversationId && api.conversationId !== doc.mainId
              ? (await tx.doc(WorkerDoc, api.conversationId)).completion
              : undefined;
          const input: DeliveryInput = {
            ...(parent ? { parentAssignment: parent.owner } : {}),
            workerId: id,
            childId: child,
            mainId: doc.mainId!,
            prompt: args.prompt!,
            notice: presentInputNotice(
              buildSubagentRuntimeNotice(0, args.prompt!),
              selected.presentation,
            ),
            ...(args.action === "run" || args.action === "resume" || args.action === "queue"
              ? { transferAction: args.action }
              : {}),
            ...(api.steeringPeer ? { steeringPeer: api.steeringPeer } : {}),
            ...(files.length ? { files } : {}),
            report: api.remoteAssignment === undefined,
            ...(api.remoteAssignment ? { remoteAssignment: api.remoteAssignment } : {}),
            change: { ...change, cwd: ws.path } as RunChange,
            workspaceId: ws.id,
          };
          if (args.action === "queue" && currentWorker?.active !== undefined)
            input.previous = currentWorker.active;
          const taskId = await tx.createTask(Delivery, input, {
            ownership: { kind: "conversation" },
            background: true,
          });
          if (parent) {
            parent.children ??= {};
            parent.children[id] = taskId;
          }
          doc.workers[id]!.active = taskId;
          doc.workers[id]!.startedAtMs = Date.now();
          doc.calls[String(api.taskId)] = { workerId: id, taskId };
          call.call = { workerId: id, taskId };
          return { workerId: id, taskId };
        }, ctx);
      const result = await admit();
      await api.details(
        {
          conversationId: Number(result.workerId),
          subagent: {
            sessionId: result.workerId,
            prompt: args.prompt,
            workspaceId: ws.id,
            respondIn: "session",
          },
        },
        ctx,
      );
      services.harness.resume();
      return {
        ...reply(`Started. Session ID: ${result.workerId}`),
        ...(api.remoteAssignment
          ? {
              details: {
                assignmentId: String(result.taskId),
                originRequestId: api.remoteAssignment.requestId,
              },
            }
          : {}),
      };
    },
  };
  const subagent = defineTool(workerTool);

  return {
    command: workerTool.execute,
    query(args: WorkerCommand, ctx: Context, catalog?: WorkerCatalogQuery) {
      return queryWorkers(
        args,
        {
          snapshot: services.harness.snapshot.bind(services.harness),
          commit: (fn, context) => services.main.commit(fn, context),
        },
        ctx,
        catalog,
      );
    },
    Anchor,
    AwaitChild,
    AwaitGroup,
    createWorker,
    subagent,
    stopWorker,
    async canStopWorker(workerId: string, ctx: Context) {
      const stop = await captureStop(workerId, ctx);
      return stop !== undefined && stop.targets.length > 0;
    },
  };
}
