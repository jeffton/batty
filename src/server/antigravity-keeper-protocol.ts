import type {
  AntigravityPromptBlock,
  AntigravityTurnResult,
  AntigravityUsage,
} from "./antigravity-acp";
import type { ExternalMcpResult, ExternalMcpTool } from "./external-mcp";

export type KeeperRequest = {
  prompt: readonly AntigravityPromptBlock[];
  tools: readonly ExternalMcpTool[];
  modelId: string;
  effort?: string;
  sessionId?: string;
  executable?: string;
};

export type KeeperEventData =
  | { type: "text"; delta: string; kind: "message" | "thought" }
  | { type: "usage"; usage: AntigravityUsage }
  | { type: "tool"; id: string; name: string; args: Record<string, unknown> };

export type KeeperEvent = KeeperEventData & { seq: number };

export type KeeperReceipt =
  | { status: "done"; result: AntigravityTurnResult; contextUsage?: { used: number; size: number } }
  | { status: "failed"; error: string }
  | { status: "stopped" }
  | { status: "boundary"; sessionId?: string }
  | { status: "mcp-deadline"; toolIds: string[] };

export type KeeperToolReply =
  | { result: ExternalMcpResult; entry?: number }
  | { terminate: true }
  | { error: string };

export const KEEPER_EVENTS = "events.jsonl";
export const KEEPER_RECEIPT = "receipt.json";
export const KEEPER_RELEASE = "release";
export const KEEPER_STOP = "stop";
export const KEEPER_DEADLINE = "mcp-deadline";
export const KEEPER_CANCEL_TOOLS = "cancel-tools";
export const keeperToolReplyName = (id: string) => `tool-${id}.json`;
