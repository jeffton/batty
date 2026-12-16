import type { ServerEvent } from "@/shared/types";
import type { Runtime } from "./runtime";

export function observeAppStatus(
  runtime: Pick<
    Runtime,
    "providerAuth" | "providerUsage" | "tools" | "config" | "appearanceListeners"
  >,
  buildId: string,
  emit: (event: ServerEvent) => Promise<void>,
  signal: AbortSignal,
  onError: (error: unknown) => void,
): () => void {
  let closed = false;
  let pending = Promise.resolve();
  const send = (event: ServerEvent) => {
    pending = pending
      .then(async () => {
        if (!closed) await emit(event);
      })
      .catch(onError);
  };
  send({ type: "build", buildId });
  const appearanceChanged = (appearance: Runtime["config"]["appearance"]) =>
    send({ type: "appearance", appearance });
  runtime.appearanceListeners.add(appearanceChanged);
  appearanceChanged(runtime.config.appearance);
  const unsubscribeProvider = runtime.providerAuth.subscribeAttempts((attempt) =>
    send({ type: "provider-auth-attempt", attempt }),
  );
  const unsubscribeMcp = runtime.tools.mcp.subscribeAttempts((attempt) =>
    send({ type: "mcp-auth-attempt", attempt }),
  );
  send({
    type: "auth-attempts",
    provider: runtime.providerAuth.listAuthAttempts(),
    mcp: runtime.tools.mcp.listAuthAttempts(),
  });
  const unsubscribeUsage = runtime.providerUsage.subscribe((update) =>
    send({ type: "provider-usage", update }),
  );
  const unsubscribeAntigravityUsage = runtime.providerUsage.antigravity.subscribe((usage) =>
    send({ type: "antigravity-usage", usage }),
  );
  const close = () => {
    if (closed) return;
    closed = true;
    runtime.appearanceListeners.delete(appearanceChanged);
    unsubscribeProvider();
    unsubscribeMcp();
    unsubscribeUsage();
    unsubscribeAntigravityUsage();
    signal.removeEventListener("abort", close);
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  return close;
}
