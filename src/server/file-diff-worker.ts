import { parentPort, workerData } from "node:worker_threads";
import { generateUnifiedPatch, prepareEdit } from "@earendil-works/pi-coding-agent/edit-diff";
import type { DurableFileChange } from "./agent-turn-file-changes";

export type FileDiffJob =
  | { kind: "edit"; args: Parameters<typeof prepareEdit> }
  | { kind: "patches"; changes: DurableFileChange[] };

const job: FileDiffJob = workerData;
parentPort!.postMessage(
  job.kind === "edit"
    ? prepareEdit(...job.args)
    : job.changes.map(({ path, before, after }) => ({
        path,
        patch: generateUnifiedPatch(path, before ?? "", after),
      })),
);
