import { type TaskId, type Tx } from "@earendil-works/pi-durable";
import { isOneShot } from "./cron-schedule.js";
import { ArchivedRun, ArchivedWorker, DeliveryRecord } from "./orchestration-history.js";
import { OrchestrationDoc, type CronJob, type CronRun } from "./orchestration-state.js";

export function removeCompletedOneShot(jobs: Record<string, CronJob>, run: CronRun) {
  const job = jobs[run.jobId];
  if (
    job &&
    isOneShot(job.schedule) &&
    (job.schedule.kind !== "multiple" ||
      job.schedule.triggers.every(
        (trigger) => trigger.kind === "at" && Date.parse(trigger.at) <= run.startedAt,
      )) &&
    !job.enabled &&
    job.nextAt === undefined &&
    job.updatedAt <= run.startedAt &&
    run.status === "completed" &&
    run.finishedAt !== undefined
  ) {
    run.job ??= JSON.parse(JSON.stringify(job)) as CronJob;
    delete jobs[job.id];
  }
}
export async function archiveCronRun(tx: Tx, runs: Record<string, CronRun>, run: CronRun) {
  Object.assign(await tx.doc(ArchivedRun, run.id, run), run);
  delete runs[run.id];
}

export async function archiveWorker(tx: Tx, workerId: string, taskId: TaskId<string>) {
  const doc = await tx.doc(OrchestrationDoc);
  const worker = doc.workers[workerId];
  for (const [id, call] of Object.entries(doc.calls)) {
    if (call.taskId !== taskId) continue;
    // An await group can hold this result past archival while other members are running.
    (await tx.doc(DeliveryRecord, String(taskId), {})).sourceTool = Number(id) as TaskId;
    delete doc.calls[id];
  }
  if (worker?.active === taskId) {
    for (const call of Object.values(doc.calls)) {
      if (call.workerId === workerId && (await tx.task(call.taskId))?.state.status !== "terminal")
        return;
    }
    Object.assign(await tx.doc(ArchivedWorker, workerId, worker), worker);
    delete doc.workers[workerId];
  }
}
