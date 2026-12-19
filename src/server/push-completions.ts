import { entryMessages, type Runtime } from "./runtime";
import type { WebPushService } from "./web-push";

// Observe committed main-thread replies independently of connected browsers.
export function registerPushCompletions(
  runtime: Runtime,
  webPush: WebPushService,
  reportError: (error: unknown) => void,
): () => Promise<void> {
  const observer = runtime.harness.observeCommits({
    advance: (publication) => {
      for (const change of publication.changes) {
        if (change.type !== "entry" || change.value.conversationId !== runtime.main.id) continue;
        const messages = entryMessages([change.value]);
        const assistant = messages.findLast((message) => message.role === "assistant");
        if (!assistant || !["stop", "length"].includes(assistant.stopReason ?? "")) continue;
        const admission = webPush.wellbeing.pushMode();
        if (admission === "discard") continue;
        void webPush
          .notifyAgentCompleted({ sessionId: String(runtime.main.id), messages }, admission)
          .catch(reportError);
      }
    },
    end: () => {},
  });
  return () => {
    observer.detach();
    return webPush.flushCaptures();
  };
}
