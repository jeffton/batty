import type { JsonValue } from "@earendil-works/chord/json";
import type { WorkerCommand } from "../server/orchestration-workers";
import type { WorkerFileMetadata } from "../server/worker-files";
import type { RemoteDiscovery, WorkerModelCatalog } from "./remotes";
import type {
  SentFileDescriptor,
  ServerEvent,
  SessionMessagesPage,
  SessionState,
  UiAssistantMessage,
  UiMessage,
} from "./types";

export const NODE_PROTOCOL_VERSION = 2;

export type NodeCommandInput = {
  requestId: string;
  command: Omit<
    WorkerCommand,
    "files" | "nodeId" | "sessionIds" | "action" | "artifactRefs" | "browserId" | "modelPrefix"
  > & {
    action: Exclude<WorkerCommand["action"], "report" | "workspaces" | "models">;
  };
  files?: WorkerFileMetadata[];
  actor?: { kind: "agent" | "main"; sessionId: string };
};

export type NodeFile = Omit<SentFileDescriptor, "storedPath">;
export type NodePresentation = { sentFiles?: NodeFile[]; importErrors?: string[] };

export type NodeAssistantMessage = Omit<
  UiAssistantMessage,
  "sentFiles" | "sites" | "fileChanges" | "historicalPresentation"
> & { presentation?: NodePresentation };
export type NodeMessage = Exclude<UiMessage, UiAssistantMessage> | NodeAssistantMessage;

type NodeSessionState = Omit<SessionState, "messages" | "activeAssistant"> & {
  messages: NodeMessage[];
  activeAssistant?: NodeAssistantMessage;
};

export type NodeSessionEvent =
  | Extract<ServerEvent, { type: "state" | "tools" | "error" | "orchestration-changed" }>
  | (Omit<Extract<ServerEvent, { type: "reset" }>, "state"> & {
      state: NodeSessionState;
    })
  | (Omit<Extract<ServerEvent, { type: "assistant" }>, "assistant"> & {
      assistant?: NodeAssistantMessage;
    });

export type NodeWorkerSummary = {
  sessionId: string;
  parentId?: string;
  workspaceId: string;
  status: string;
  startedAtMs?: number;
  terminalCursor?: string;
};

/** Authenticated peer operations; owner operations are a separate contract. */
export interface NodeInputs {
  "node.identity": Record<string, never>;
  "node.discovery": Record<string, never>;
  "node.models.list": { modelPrefix?: string };
  "node.unpair": Record<string, never>;
  "node.command": NodeCommandInput;
  "node.assignment": { assignmentId: string };
  "node.assignment.sessions": { requestIds: string[] };
  "node.file": { workspaceId: string; sessionId: string; toolCallId: string; fileId: string };
  "node.catalog.watch": Record<string, never>;
  "node.session.get": { sessionId: string; after?: string };
  "node.session.subagents": { sessionId: string };
  "node.session.messages": { sessionId: string; before?: string; limit?: number };
  "node.session.watch": { sessionId: string; after?: string; delivery?: true; includeTasks?: true };
}

export interface NodeOutputs {
  "node.identity": { instanceId: string; name: string; grantId: string; protocolVersion: number };
  "node.discovery": RemoteDiscovery;
  "node.models.list": WorkerModelCatalog;
  "node.unpair": { ok: true };
  "node.command": {
    output?: JsonValue;
    details?: { assignmentId?: string; stoppedAssignmentIds?: string[]; originRequestId?: string };
    control?: JsonValue;
    isError?: boolean;
    presentation?: NodePresentation;
  };
  "node.assignment": {
    status: string;
    text?: string;
    presentation?: NodePresentation;
    originRequestId?: string;
  };
  "node.assignment.sessions": Record<
    string,
    { sessionId: string; assignmentId: string } | "pending" | null
  >;
  "node.file": NodeFile;
  "node.catalog.watch": null;
  "node.session.get": NodeSessionState;
  "node.session.subagents": import("./types").RunningSubagent[];
  "node.session.messages": Omit<SessionMessagesPage, "messages"> & { messages: NodeMessage[] };
  "node.session.watch": null;
}

export type NodeCatalogWorker = NodeWorkerSummary & { originRequestId?: string };

export interface NodeEvents {
  "node.catalog.watch": { workers: NodeCatalogWorker[] };
  "node.session.watch": NodeSessionEvent;
}

export type NodeOperation = keyof NodeInputs;
export type NodeEvent<K extends NodeOperation> = K extends keyof NodeEvents ? NodeEvents[K] : never;
