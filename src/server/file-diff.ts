import type { Edit, prepareEdit } from "@earendil-works/pi-coding-agent/edit-diff";
import type { AgentTurnFileChange } from "@/shared/types";
import type { DurableFileChange } from "./agent-turn-file-changes";
import type { FileDiffJob } from "./file-diff-worker";
import { runWorker } from "./run-worker";

const url = new URL(
  import.meta.url.endsWith(".ts") ? "./file-diff-worker.ts" : "./file-diff-worker.mjs",
  import.meta.url,
);

export function prepareFileEdit(
  raw: string,
  edits: Edit[],
  path: string,
  signal = new AbortController().signal,
) {
  const workerData: FileDiffJob = { kind: "edit", args: [raw, edits, path] };
  return runWorker<ReturnType<typeof prepareEdit>>(url, { workerData }, signal);
}

export async function filePatches(
  changes: DurableFileChange[],
  signal = new AbortController().signal,
): Promise<AgentTurnFileChange[]> {
  if (!changes.length) return [];
  const workerData: FileDiffJob = { kind: "patches", changes };
  return runWorker<AgentTurnFileChange[]>(url, { workerData }, signal);
}
