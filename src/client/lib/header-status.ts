import { formatTokenCount } from "./formatting";
import type { ConnectionState } from "../stores/app-state";

export interface HeaderStatus {
  contextTokens?: number | null;
  contextWindow?: number | null;
  contextPercent?: number | null;
  connectionState: ConnectionState;
}

export function describeStatus(status: HeaderStatus) {
  const { connectionState, contextTokens, contextPercent, contextWindow } = status;
  const connection = { online: "Connected", connecting: "Connecting", offline: "Offline" }[
    connectionState
  ];
  const windowLabel = contextWindow == null ? "?" : formatTokenCount(contextWindow);
  const context =
    contextTokens == null || contextPercent == null
      ? `Context usage unavailable · window ${windowLabel}`
      : `Last completed model request: ${formatTokenCount(contextTokens)}/${windowLabel} · ${contextPercent.toFixed(1)}%`;
  return { connection, context };
}
