import { hook, GenerationTask, LiveDoc } from "@earendil-works/pi-durable";
import { isAnswer, readTurnFileChanges } from "./agent-turn-file-changes";
import type { OrchestrationServices } from "./orchestration-state";
import { applyMessageAttachments, type PresentedAssistant } from "./message-presentation";

export function presentationHook(services: OrchestrationServices) {
  return hook(GenerationTask, {
    afterResponse: async (message: PresentedAssistant, api, ctx) => {
      await applyMessageAttachments(message, (selection) =>
        services.resolvePresentation(api.conversationId, selection),
      );
      if (isAnswer(message)) {
        const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
        const assignment = (await services.workerMetadata(api.conversationId, ctx))?.completion;
        const original = assignment?.inputs[0];
        // Await starts another model run, but leaves the worker's assignment open.
        const submission =
          original !== undefined && original !== run?.inputs[0]
            ? await (await services.harness.submission(original, ctx))?.status(ctx)
            : undefined;
        const first = submission?.entry ?? run?.first;
        if (first !== undefined) {
          const fileChanges = await readTurnFileChanges(
            (cursor) => api.entries({ minEntryId: first }, 200, cursor, ctx),
            ctx.abortSignal,
          );
          if (fileChanges.length)
            message.battyPresentation = { ...message.battyPresentation, fileChanges };
        }
      }
    },
  });
}
