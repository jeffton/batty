import { cronCommand } from "./cron-command";
import { modelChange } from "./orchestration-worker-config.js";
import { ANTIGRAVITY, isAntigravityModel } from "./antigravity-effort";
import { NETWORK_RETRY_MS } from "./network-recovery.js";
import {
  archiveCronRun,
  archiveWorker,
  removeCompletedOneShot,
} from "./orchestration-lifecycle.js";
import { randomUUID } from "node:crypto";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-durable";

import { buildCronRuntimeNotice } from "./runtime-notices.js";

import { ArchivedRun, indexRun, readRuns } from "./orchestration-history";

import {
  OrchestrationDoc,
  WorkerDoc,
  type CronDelivery,
  type CronJob,
  type CronJobInput,
  type CronRun,
  type RunChange,
  type OrchestrationServices,
} from "./orchestration-state.js";
import { advanceSchedule, normalizeSchedule, nextAt } from "./cron-schedule.js";
import type { createDeliveryTask } from "./orchestration-delivery.js";
import type { createWorkers } from "./orchestration-workers.js";

const TriggerSchema = Type.Union([
  Type.Object({ kind: Type.Literal("at"), at: Type.String() }),
  Type.Object({ kind: Type.Literal("at"), in: Type.String() }),
  Type.Object({ kind: Type.Literal("every"), every: Type.String() }),
  Type.Object({
    kind: Type.Literal("cron"),
    expression: Type.String(),
    timezone: Type.Optional(Type.String()),
  }),
]);

const context = BACKGROUND_CONTEXT;
function validateDelivery(delivery?: CronDelivery) {
  if (delivery !== undefined && !["direct", "assistant"].includes(delivery))
    throw new Error("Invalid cron delivery mode");
}

function jobTitle(title: string) {
  if (typeof title !== "string" || !title.trim()) throw new Error("Cron title is required");
  return title.trim();
}

function reply(text: string) {
  return { output: [{ type: "text" as const, text }] };
}

export function createCronScheduler(
  services: OrchestrationServices,
  Delivery: ReturnType<typeof createDeliveryTask>,
  workers: ReturnType<typeof createWorkers>,
  onError: (error: unknown) => void,
  networkAvailable: () => Promise<boolean>,
) {
  const { Anchor, createWorker } = workers;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let networkRetryAt = 0;
  const snapshot = async () => (await services.harness.snapshot(OrchestrationDoc, context))!;
  const listJobs = async (workspaceId?: string) =>
    Object.values((await snapshot()).jobs).filter(
      (j) => workspaceId === undefined || j.workspaceId === workspaceId,
    );
  const listJobSummaries = async (workspaceId?: string) =>
    (await listJobs(workspaceId)).map(
      ({ id, title, workspaceId, enabled, schedule, nextAt, retryAt }) => ({
        id,
        title,
        workspaceId,
        enabled,
        schedule,
        nextAt,
        retryAt,
      }),
    );
  const getJob = async (id: string) => {
    const job = (await snapshot()).jobs[id];
    if (!job) throw new Error(`Unknown cron job: ${id}`);
    return job;
  };
  const listRunLogs = async (jobId?: string, limit = 100, workspaceId?: string) =>
    readRuns(services.harness, context, jobId, limit, workspaceId);
  async function validateSelection(model: string | undefined, effort: string | undefined) {
    const inherited =
      model === undefined && effort !== undefined
        ? (await services.main.agent(context)).model
        : undefined;
    const change = modelChange(model, effort, inherited?.provider);
    const selected = change.model ?? inherited;
    if (selected?.provider === ANTIGRAVITY)
      await services.validateAntigravityModel?.(`${ANTIGRAVITY}/${selected.modelId}`, effort);
  }
  const listRunningCron = async (jobId?: string) => {
    const running: CronRun[] = [];
    for (const run of Object.values((await snapshot()).runs)) {
      const task = await services.harness.getTask(run.taskId, context);
      if (task?.state.status !== "terminal") {
        if (!jobId || run.jobId === jobId) running.push(run);
        continue;
      }
      const outcome = task.state.outcome;
      await services.main.commit(async (tx) => {
        const doc = await tx.doc(OrchestrationDoc);
        const current = doc.runs[run.id];
        if (!current || current.taskId !== run.taskId) return;
        current.status =
          outcome.status === "completed"
            ? "completed"
            : outcome.status === "aborted"
              ? "aborted"
              : "failed";
        current.finishedAt = Date.now();
        removeCompletedOneShot(doc.jobs, current);
        await archiveCronRun(tx, doc.runs, current);
        await archiveWorker(tx, current.sessionId, current.taskId);
      }, context);
    }
    return running;
  };
  const tick = async () => {
    if (closed) return;
    const now = Date.now();
    const running = new Set((await listRunningCron()).map((run) => run.jobId));
    const due = (await listJobs()).filter(
      (job): job is CronJob & { nextAt: number } =>
        !running.has(job.id) &&
        job.enabled &&
        job.nextAt !== undefined &&
        job.nextAt <= now &&
        (job.retryAt === undefined || job.retryAt <= now),
    );
    if (due.length) {
      if (networkRetryAt > now) return;
      if (!(await networkAvailable())) {
        networkRetryAt = Date.now() + NETWORK_RETRY_MS;
        return;
      }
      networkRetryAt = 0;
      if (closed) return;
    }
    for (const job of due) {
      try {
        const ws = await services.workspace(job.workspaceId);
        const agent = await services.main.agent(context);
        const runningAntigravity =
          job.model === undefined
            ? agent.model?.provider === ANTIGRAVITY
            : isAntigravityModel(job.model);
        const effort = runningAntigravity && !job.antigravityConfig ? undefined : job.thinkingLevel;
        const change = modelChange(job.model, effort, agent.model?.provider);
        await services.main.commit(async (tx) => {
          const doc = await tx.doc(OrchestrationDoc);
          const current = doc.jobs[job.id];
          if (!current?.enabled || JSON.stringify(current) !== JSON.stringify(job)) return;
          const runId = `${job.id}:${job.nextAt}`;
          if (Object.values(doc.runs).some((run) => run.jobId === job.id)) return;
          const anchor = await tx.createTask(Anchor, null, {
            ownership: { kind: "conversation" },
            background: true,
          });
          const child = await createWorker(
            tx,
            anchor,
            services.main.id,
            ws,
            job.prompt,
            agent,
            change,
          );
          const metadata = await tx.doc(WorkerDoc, child);
          metadata.isCron = true;
          metadata.isSubagent = false;
          metadata.cronJobId = job.id;
          const taskId = await tx.createTask(
            Delivery,
            {
              workerId: String(child),
              childId: child,
              mainId: services.main.id,
              prompt: job.prompt,
              notice: {
                ...buildCronRuntimeNotice({
                  scheduleLabel: JSON.stringify(job.schedule),
                  prompt: job.prompt,
                  now: new Date(now),
                }),
                data: { cron: { workspaceId: ws.id, cwd: ws.path, runId } },
              },
              report: true,
              delivery: job.delivery ?? "assistant",
              runId,
              change: { ...change, cwd: ws.path } as RunChange,
              workspaceId: ws.id,
            },
            { ownership: { kind: "conversation" }, background: true },
          );
          doc.workers[String(child)]!.active = taskId;
          doc.runs[runId] = {
            id: runId,
            jobId: job.id,
            workspaceId: ws.id,
            scheduledAt: job.nextAt,
            startedAt: now,
            taskId,
            sessionId: String(child),
            status: "running",
            job: structuredClone(job),
          };
          await indexRun(tx, doc.runs[runId]!);
          current.nextAt = advanceSchedule(current.schedule, job.nextAt, now);
          delete current.retryAt;
          if (current.nextAt === undefined) {
            current.enabled = false;
            delete current.nextAt;
          }
        }, context);
        services.harness.resume();
      } catch (error) {
        onError(error);
        await services.main.commit(async (tx) => {
          const current = (await tx.doc(OrchestrationDoc)).jobs[job.id];
          if (current && JSON.stringify(current) === JSON.stringify(job))
            current.retryAt = Date.now() + 60000;
        }, context);
      }
    }
  };
  const arm = async () => {
    if (timer) clearTimeout(timer);
    if (closed) return;
    const doc = await snapshot();
    const running = new Set(Object.values(doc.runs).map((run) => run.jobId));
    // Keep blocked deadlines pending for coalescing, but use the normal housekeeping
    // interval instead of repeatedly arming a timer for an already overdue job.
    const due = Object.values(doc.jobs)
      .filter((j) => j.enabled && j.nextAt !== undefined && !running.has(j.id))
      .map((j) => Math.max(j.nextAt!, j.retryAt ?? 0));
    const delay = Math.max(
      1,
      Math.min(60000, Math.max(Math.min(...due), networkRetryAt) - Date.now()),
    );
    timer = setTimeout(() => {
      void tick()
        .catch(onError)
        .finally(() => arm().catch(onError));
    }, delay);
    timer.unref();
  };
  const addJob = async (input: CronJobInput) => {
    const title = jobTitle(input.title);
    validateDelivery(input.delivery);
    if (!input.prompt.trim()) throw new Error("Cron prompt is required");
    const effort = input.thinkingLevel || undefined;
    await validateSelection(input.model, effort);
    const ws = await services.workspace(input.workspaceId);
    const now = Date.now();
    const schedule = normalizeSchedule(input.schedule, now);
    const job: CronJob = {
      title,
      id: randomUUID(),
      workspaceId: ws.id,
      enabled: input.enabled ?? true,
      prompt: input.prompt,
      schedule,
      delivery: input.delivery ?? "assistant",
      createdAt: now,
      updatedAt: now,
      antigravityConfig: true,
    };
    if (input.model) job.model = input.model;
    if (effort !== undefined) job.thinkingLevel = effort;
    const next = nextAt(schedule, now);
    if (next !== undefined) job.nextAt = next;
    await services.main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id] = job;
    }, context);
    await arm();
    return job;
  };
  const importJob = async (input: CronJob) => {
    const title = jobTitle(input.title);
    validateDelivery(input.delivery);
    if (!input.id || !input.prompt.trim()) throw new Error("Cron id and prompt are required");
    if (typeof input.enabled !== "boolean") throw new Error("Cron enabled must be boolean");
    if (!Number.isFinite(input.createdAt) || !Number.isFinite(input.updatedAt))
      throw new Error("Invalid cron timestamp");
    for (const value of [input.nextAt, input.retryAt]) {
      if (value !== undefined && !Number.isFinite(value)) throw new Error("Invalid cron timestamp");
    }
    if (input.antigravityConfig) await validateSelection(input.model, input.thinkingLevel);
    else modelChange(input.model, input.thinkingLevel);
    const ws = await services.workspace(input.workspaceId);
    const schedule = normalizeSchedule(input.schedule, Date.now(), true);
    if (schedule.kind === "multiple" && input.nextAt !== nextAt(schedule, Date.now()))
      throw new Error("Job nextAt must match the earliest trigger nextAt");
    const job: CronJob = {
      title,
      id: input.id,
      workspaceId: ws.id,
      enabled: input.enabled,
      prompt: input.prompt,
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      schedule,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    };
    if (input.antigravityConfig) job.antigravityConfig = true;
    if (input.model !== undefined) job.model = input.model;
    if (input.thinkingLevel !== undefined) job.thinkingLevel = input.thinkingLevel;
    if (input.nextAt !== undefined) job.nextAt = input.nextAt;
    if (input.retryAt !== undefined) job.retryAt = input.retryAt;
    await services.main.commit(async (tx) => {
      const doc = await tx.doc(OrchestrationDoc);
      if (doc.jobs[job.id]) throw new Error(`Cron job already exists: ${job.id}`);
      doc.jobs[job.id] = job;
    }, context);
    await arm();
    return job;
  };
  const updateJob = async (id: string, input: Partial<CronJobInput>) => {
    validateDelivery(input.delivery);
    const previous =
      input.model !== undefined || input.thinkingLevel !== undefined ? await getJob(id) : undefined;
    const nextModel = input.model ?? previous?.model;
    const effort =
      input.thinkingLevel !== undefined
        ? input.thinkingLevel || undefined
        : !previous?.antigravityConfig && isAntigravityModel(previous?.model)
          ? undefined
          : previous?.thinkingLevel;
    if (previous) await validateSelection(nextModel, effort);
    const title = input.title !== undefined ? jobTitle(input.title) : undefined;
    const ws = input.workspaceId ? await services.workspace(input.workspaceId) : undefined;
    const now = Date.now();
    const schedule = input.schedule ? normalizeSchedule(input.schedule, now) : undefined;
    const job = await services.main.commit(async (tx) => {
      const doc = await tx.doc(OrchestrationDoc);
      const job = doc.jobs[id];
      if (!job) throw new Error(`Unknown cron job: ${id}`);
      if (title !== undefined) job.title = title;
      if (input.prompt !== undefined) {
        if (!input.prompt.trim()) throw new Error("Cron prompt is required");
        job.prompt = input.prompt;
      }
      if (input.enabled !== undefined) job.enabled = input.enabled;
      if (previous) {
        if (
          previous.model !== job.model ||
          previous.thinkingLevel !== job.thinkingLevel ||
          previous.antigravityConfig !== job.antigravityConfig
        )
          throw new Error("Cron model changed while validating the update");
        if (input.model !== undefined) job.model = input.model;
        if (effort === undefined) delete job.thinkingLevel;
        else job.thinkingLevel = effort;
        job.antigravityConfig = true;
      }
      if (input.delivery !== undefined) job.delivery = input.delivery;
      if (ws) job.workspaceId = ws.id;
      if (schedule) job.schedule = schedule;
      if (schedule || (input.enabled === true && job.nextAt === undefined))
        job.nextAt = nextAt(job.schedule, now);
      // Cosmetic renames must not mark an executing one-shot as edited for retirement.
      if (
        ["prompt", "enabled", "model", "thinkingLevel", "delivery", "workspaceId", "schedule"].some(
          (field) => input[field as keyof CronJobInput] !== undefined,
        )
      ) {
        job.updatedAt = now;
        delete job.retryAt;
      }
      return JSON.parse(JSON.stringify(job)) as CronJob;
    }, context);
    await arm();
    return job;
  };
  const removeJob = async (id: string) => {
    await services.main.commit(async (tx) => {
      const jobs = (await tx.doc(OrchestrationDoc)).jobs;
      if (!jobs[id]) throw new Error(`Unknown cron job: ${id}`);
      delete jobs[id];
    }, context);
    await arm();
  };
  const stopRunning = async (runId: string) => {
    const run =
      (await snapshot()).runs[runId] ??
      (await services.harness.snapshot(ArchivedRun, runId, context));
    if (!run) throw new Error(`Unknown cron run: ${runId}`);
    await services.harness.abortTask(run.taskId, context);
  };
  const commands = {
    listJobSummaries,
    getJob,
    importJob,
    addJob,
    updateJob,
    removeJob,
    listRunningCron,
    listRunLogs,
    stopRunning,
  };
  const cron = defineTool({
    name: "cron",
    description:
      "Manage scheduled tasks. add requires title, prompt and schedule; update accepts title. Use schedule={kind:'multiple',triggers:[...]} to give one job several at/every/cron triggers. Due triggers coalesce into one run; each recurring trigger keeps its cadence. Replacing schedule resets all trigger deadlines. list returns compact summaries across all workspaces unless workspaceId filters them, without prompts; get requires jobId and returns full job details including prompt. Each run starts a fresh worker in the selected workspace. All workers receive their installation's main OptChat memory, regardless of workspace. delivery=assistant (default) sends an internal result to the main assistant, which is responsible for delivering the requested output. delivery=direct shows the result unchanged to the user and retains it as main context marked already delivered; do not redeliver it. Failed direct runs are reported to the assistant, not shown as successful direct output. Return NO_REPLY for no user-visible output.",
    replay: "unsafe",
    parameters: Type.Object({
      action: Type.String(),
      jobId: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      runId: Type.Optional(Type.String()),
      workspaceId: Type.Optional(Type.String()),
      enabled: Type.Optional(Type.Boolean()),
      delivery: Type.Optional(Type.Union([Type.Literal("direct"), Type.Literal("assistant")])),
      prompt: Type.Optional(Type.String()),
      model: Type.Optional(
        Type.String({
          description: "Exact model ID from subagent workspaces discovery, including provider.",
        }),
      ),
      thinkingLevel: Type.Optional(
        Type.String({
          description:
            "Select a supported effort from the model's thinkingLevels; omit for Antigravity models without one. Use an empty string on update to clear the override.",
        }),
      ),
      limit: Type.Optional(Type.Number()),
      schedule: Type.Optional(
        Type.Union([
          TriggerSchema,
          Type.Object({
            kind: Type.Literal("multiple"),
            triggers: Type.Array(TriggerSchema, { minItems: 1 }),
          }),
        ]),
      ),
    }),
    execute: async (args, api): Promise<ReturnType<typeof reply>> => {
      if (args.action === "import") throw new Error("Unknown cron action: import");
      const input =
        args.action === "add"
          ? {
              ...args,
              workspaceId: (await services.workspace(args.workspaceId, api.conversationId)).id,
            }
          : args;
      const result = await cronCommand(commands, input);
      if (args.action === "remove") return reply("Removed.");
      if (args.action === "stop-running") return reply("Stopped.");
      return reply(JSON.stringify(result));
    },
  });
  return {
    cron,
    listJobs,
    ...commands,
    tick,
    async start() {
      closed = false;
      await tick();
      await arm();
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
    },
  };
}
