import { entryMessages, type Runtime } from "./runtime";
import type { WebPushService } from "./web-push";

// Observe committed main-thread replies independently of connected browsers.
export function registerPushCompletions(
  runtime: Runtime,
  webPush: WebPushService,
  reportError: (error: unknown) => void,
): () => Promise<void> {
  let sending = Promise.resolve();
  let capturing = Promise.resolve();
  const observer = runtime.harness.observeCommits({
    advance: (publication) => {
      for (const change of publication.changes) {
        if (change.type !== "entry" || change.value.conversationId !== runtime.main.id) continue;
        const messages = entryMessages([change.value]);
        const assistant = messages.findLast((message) => message.role === "assistant");
        if (!assistant || !["stop", "length"].includes(assistant.stopReason ?? "")) continue;
        const admission = webPush.wellbeing.pushMode();
        if (admission === "discard") continue;
        if (admission === "defer") {
          capturing = capturing
            .then(() =>
              webPush.notifyAgentCompleted(
                { sessionId: String(runtime.main.id), messages },
                admission,
              ),
            )
            .catch(reportError);
        } else {
          sending = sending
            .then(async () => {
              const state = await runtime.state("main", undefined, false);
              await webPush.notifyAgentCompleted({ ...state, messages }, admission);
            })
            .catch(reportError);
        }
      }
    },
    end: () => {},
  });
  return () => {
    observer.detach();
    return capturing;
  };
}
