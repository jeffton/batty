import { readAttachmentText } from "@/shared/message-attachments";
import {
  describePresentation,
  selectMessageAttachments,
  type MessagePresentation,
  type SelectionResolver,
} from "./message-presentation";
import type { WorkerCommand } from "./orchestration-workers";
import type { RuntimeNotice } from "./runtime-notices";

export async function selectWorkerInput(
  args: WorkerCommand,
  resolve: SelectionResolver,
  sending: boolean,
  receiving: boolean,
) {
  if (!args.prompt || !["run", "resume", "queue", "steer"].includes(args.action)) return { args };
  const parsed = readAttachmentText(args.prompt);
  if (!parsed.selections.length && !parsed.errors.length) return { args };
  if (receiving) throw new Error("Select remote input files on the sending installation");
  const prompt = parsed.text;
  if (!sending)
    return {
      args: { ...args, prompt },
      presentation: await selectMessageAttachments(parsed, resolve),
    };
  if (parsed.errors.length) throw new Error(parsed.errors.join("\n"));
  const refs = [...new Set(parsed.selections.flatMap((selection) => selection.artifactRefs ?? []))];
  if (
    refs.some((ref) => !ref.startsWith("file:")) ||
    parsed.selections.some((selection) => selection.browserId !== undefined)
  )
    throw new Error("Only selected files cross installations");
  const files = args.files ?? [];
  const alreadySelected = new Set(files.flatMap((file) => ("ref" in file ? [file.ref] : [])));
  return {
    args: {
      ...args,
      prompt,
      files: [...files, ...refs.filter((ref) => !alreadySelected.has(ref)).map((ref) => ({ ref }))],
    },
  };
}

export function presentInputNotice(notice: RuntimeNotice, presentation?: MessagePresentation) {
  if (!presentation || !Object.keys(presentation).length) return notice;
  return {
    ...notice,
    text: describePresentation(notice.text, presentation),
    data: { ...notice.data, runtimePresentation: presentation },
  };
}
