import type { NodeMessage } from "../shared/node-api";
import type { UiMessage } from "../shared/types";

export function isValidPeerSessionId(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

export const remoteSessionId = (node: string, session: string) => `remote:${node}:${session}`;
export function parseRemoteSession(id: string) {
  const match = /^remote:([A-Za-z0-9_-][A-Za-z0-9._-]*):(\d+)$/.exec(id);
  return match ? { node: match[1]!, session: match[2]! } : undefined;
}

export function remoteDelivery(message: UiMessage | NodeMessage) {
  return (
    message.role === "custom" &&
    (message.customType === "batty.remote-report" || message.customType === "batty.remote-result")
  );
}

export function isOriginDelivery(message: UiMessage, grantId: string) {
  return (
    message.role === "custom" &&
    remoteDelivery(message) &&
    (message.data?.assignment as { grantId?: string } | undefined)?.grantId === grantId
  );
}

export function projectRemoteSender(
  message: Extract<NodeMessage, { role: "custom" }>,
  node: string,
  name: string,
): Extract<NodeMessage, { role: "custom" }> {
  const sender = message.steeringSender;
  // A transcript may identify sessions on the connected peer, not on another installation.
  if (message.transferOrigin)
    return {
      ...message,
      steeringSender: { kind: "peer", name: message.transferOrigin.label },
    };
  if (sender?.kind === "main") return { ...message, steeringSender: { kind: "main", name } };
  if (sender?.kind !== "agent") return message;
  return {
    ...message,
    steeringSender: /^\d+$/.test(sender.sessionId)
      ? {
          kind: "agent",
          sessionId: remoteSessionId(node, sender.sessionId),
          name: `Agent ${sender.sessionId} · ${name}`,
        }
      : { kind: "peer", name: sender.name ?? sender.sessionId },
  };
}
