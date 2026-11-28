import { hook, GenerationTask, LiveDoc, type EntryRecord } from "@earendil-works/pi-durable";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { DurableFileChange } from "./agent-turn-file-changes";
import { WorkerDoc, type OrchestrationServices } from "./orchestration-state";
import {
  extractSelection,
  type MessagePresentation,
  type PresentedAssistant,
} from "./message-presentation";

export function messageDiffs(entries: readonly EntryRecord[]) {
  const mutations = entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "toolResult"
        ? ((message.details as { battyFileChanges?: DurableFileChange[] } | undefined)
            ?.battyFileChanges ?? [])
        : [],
    ),
  );
  mutations.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const changes = new Map<string, DurableFileChange>();
  for (const change of mutations) {
    const first = changes.get(change.path);
    changes.set(change.path, { ...change, before: first ? first.before : change.before });
  }
  return [...changes.values()]
    .filter((change) => change.before !== change.after)
    .sort((left, right) => left.path.localeCompare(right.path))
    .map(({ path, before, after }) => ({
      path,
      patch: generateUnifiedPatch(path, before ?? "", after),
    }));
}

function isAnswer(message: AssistantMessage) {
  return (
    message.stopReason === "stop" ||
    message.stopReason === "length" ||
    (message.stopReason === "toolUse" &&
      !message.content.some((block) => block.type === "toolCall"))
  );
}

export function presentationHook(services: OrchestrationServices) {
  return hook(GenerationTask, {
    afterResponse: async (message: PresentedAssistant, api, ctx) => {
      if (!["stop", "toolUse", "length"].includes(message.stopReason)) {
        // Failed attempts never select anything.
        try {
          extractSelection(message);
        } catch {
          /* the provider failure already reports the error */
        }
        return;
      }
      let presentation: MessagePresentation = {};
      try {
        const selection = extractSelection(message);
        if (selection)
          presentation = await services.resolvePresentation(api.conversationId, selection);
      } catch (error) {
        message.content.push({
          type: "text",
          text: `\n\nAttachment selection failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      if (isAnswer(message)) {
        const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
        const assignment = (await api.snapshot(WorkerDoc, api.conversationId, ctx))?.completion;
        const original = assignment?.inputs[0];
        // Await starts another model run, but leaves the worker's assignment open.
        const submission =
          original !== undefined && original !== run?.inputs[0]
            ? await (await services.harness.submission(original, ctx))?.status(ctx)
            : undefined;
        const first = submission?.entry ?? run?.first;
        if (first !== undefined) {
          const entries: EntryRecord[] = [];
          let cursor;
          do {
            const page = await api.entries({ minEntryId: first }, 200, cursor, ctx);
            const boundary = page.items.findIndex((entry) =>
              entry.model?.some(
                (candidate) => candidate.role === "assistant" && isAnswer(candidate),
              ),
            );
            entries.push(...(boundary < 0 ? page.items : page.items.slice(0, boundary)));
            cursor = boundary < 0 ? page.next : undefined;
          } while (cursor);
          const fileChanges = messageDiffs(entries.reverse());
          if (fileChanges.length) presentation.fileChanges = fileChanges;
        }
      }
      if (Object.keys(presentation).length) message.battyPresentation = presentation;
    },
  });
}
