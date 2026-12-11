import type { StoredCronJob } from "../shared/owner-api";
import type { createCronScheduler } from "./orchestration-cron";
import type { CronJob, CronJobInput, CronRun } from "./orchestration-state";

type CronOperations =
  | "listJobSummaries"
  | "getJob"
  | "importJob"
  | "addJob"
  | "updateJob"
  | "removeJob"
  | "listRunningCron"
  | "listRunLogs"
  | "stopRunning";

export type CronRequest = Partial<CronJobInput> & {
  action: string;
  jobId?: string;
  runId?: string;
  limit?: number;
};

export function cronJobView(job: CronJob): StoredCronJob {
  const { antigravityConfig: _antigravityConfig, ...details } = job;
  return details;
}

function cronRunView({ job, ...run }: CronRun) {
  return job ? { ...run, job: cronJobView(job) } : run;
}

export async function cronCommand(
  orchestration: Pick<ReturnType<typeof createCronScheduler>, CronOperations>,
  input: CronRequest,
) {
  switch (input.action) {
    case "list":
      return orchestration.listJobSummaries(input.workspaceId);
    case "get":
      return cronJobView(await orchestration.getJob(input.jobId!));
    case "import":
      return cronJobView(await orchestration.importJob(input as unknown as CronJob));
    case "add":
      return cronJobView(await orchestration.addJob(input as CronJobInput));
    case "update":
      return cronJobView(await orchestration.updateJob(input.jobId!, input));
    case "remove":
      await orchestration.removeJob(input.jobId!);
      return { ok: true };
    case "list-running":
      return (await orchestration.listRunningCron(input.jobId)).map(cronRunView);
    case "list-run-logs":
      return (await orchestration.listRunLogs(input.jobId, input.limit, input.workspaceId)).map(
        cronRunView,
      );
    case "stop-running": {
      if (input.runId) await orchestration.stopRunning(input.runId);
      else {
        for (const run of await orchestration.listRunningCron(input.jobId))
          await orchestration.stopRunning(run.id);
      }
      return { ok: true };
    }
    default:
      throw new Error(`Unknown cron action: ${input.action}`);
  }
}
