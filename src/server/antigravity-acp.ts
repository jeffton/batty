import { AntigravityTransport, createAntigravityWorkspace } from "./antigravity-transport";

export type AntigravityPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export type AntigravityMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { name: string; type: "http" | "sse"; url: string; headers: { name: string; value: string }[] };

export type AntigravityToolActivity = {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
};

export type AntigravityUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
};

export type AntigravityStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export type AntigravityTurnResult = {
  sessionId: string;
  stopReason: AntigravityStopReason;
  usage?: AntigravityUsage;
};

export type AntigravityTurnOptions = {
  prompt: readonly AntigravityPromptBlock[];
  executable?: string;
  workspaceRoot?: string;
  modelId?: string;
  sessionId?: string;
  mcpServers?: readonly AntigravityMcpServer[];
  signal?: AbortSignal;
  allowTool?: (tool: AntigravityToolActivity) => boolean;
  onSession?: (sessionId: string) => void | Promise<void>;
  onText?: (text: string, kind: "message" | "thought") => void;
  onTool?: (activity: AntigravityToolActivity) => void;
  onUsage?: (usage: AntigravityUsage) => void;
  onContextUsage?: (usage: { used: number; size: number }) => void;
  onDone?: (result: AntigravityTurnResult) => void;
};

type SessionUpdate = {
  sessionId: string;
  update:
    | {
        sessionUpdate: "agent_message_chunk" | "agent_thought_chunk";
        content: { type: string; text?: string };
      }
    | ({ sessionUpdate: "tool_call" | "tool_call_update" } & AntigravityToolActivity)
    | { sessionUpdate: "usage_update"; used: number; size: number };
};

type PermissionRequest = {
  sessionId: string;
  toolCall: AntigravityToolActivity;
  options: { kind: string; optionId: string }[];
};

function emitUpdate(update: SessionUpdate["update"], options: AntigravityTurnOptions) {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
      if (update.content.type === "text" && update.content.text !== undefined) {
        options.onText?.(
          update.content.text,
          update.sessionUpdate === "agent_message_chunk" ? "message" : "thought",
        );
      }
      break;
    case "tool_call":
    case "tool_call_update":
      options.onTool?.(update);
      break;
    case "usage_update":
      options.onContextUsage?.({ used: update.used, size: update.size });
      break;
  }
}

function permissionOutcome(
  request: PermissionRequest,
  allowed: boolean,
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const option = request.options.find(
    ({ kind }) => kind === (allowed ? "allow_once" : "reject_once"),
  );
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

export async function runAntigravityTurn(
  options: AntigravityTurnOptions,
): Promise<AntigravityTurnResult> {
  options.signal?.throwIfAborted();
  const workspace = await createAntigravityWorkspace(options.workspaceRoot);
  try {
    options.signal?.throwIfAborted();
    return await runInWorkspace(options, workspace.cwd);
  } finally {
    await workspace.close();
  }
}

async function runInWorkspace(options: AntigravityTurnOptions, cwd: string) {
  const { signal } = options;
  const mcpServers = options.mcpServers ?? [];
  const prefixes = mcpServers.map(({ name }) => `mcp_${name}_`);
  let activeSession: string | undefined;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const transport = new AntigravityTransport(cwd, options.executable ?? "agy", (message) => {
    if (message.id !== undefined) {
      if (message.method === "session/request_permission") {
        const request = message.params as PermissionRequest;
        const matches = request.sessionId === activeSession;
        const { toolCall } = request;
        const allowed =
          matches &&
          !signal?.aborted &&
          prefixes.some((prefix) => toolCall.name?.startsWith(prefix)) &&
          options.allowTool?.(toolCall);
        const outcome =
          signal?.aborted || !matches
            ? { outcome: "cancelled" }
            : permissionOutcome(request, allowed === true);
        transport.respond(message.id, { outcome });
      } else {
        transport.unsupported(message.id);
      }
    } else if (message.method === "session/update") {
      const { sessionId, update } = message.params as SessionUpdate;
      if (sessionId === activeSession) emitUpdate(update, options);
    }
  });

  function cancel() {
    const error = new Error("Antigravity turn aborted", { cause: signal?.reason });
    if (!activeSession) {
      transport.fail(error);
      return;
    }
    transport.notify("session/cancel", { sessionId: activeSession });
    // Allow ACP to acknowledge cancellation through the pending prompt response.
    abortTimer = setTimeout(() => transport.fail(error), 1000);
  }

  signal?.addEventListener("abort", cancel, { once: true });
  let result: AntigravityTurnResult;
  try {
    const initialize = await transport.request<{
      protocolVersion: number;
      agentCapabilities: { promptCapabilities?: { image?: boolean } };
    }>("initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (initialize.protocolVersion !== 1) {
      throw new Error(`Unsupported Antigravity ACP version: ${initialize.protocolVersion}`);
    }
    if (
      options.prompt.some(({ type }) => type === "image") &&
      !initialize.agentCapabilities.promptCapabilities?.image
    ) {
      throw new Error("Antigravity ACP does not support image prompts");
    }

    const workspace = { cwd, mcpServers };
    const sessionId =
      options.sessionId ??
      (await transport.request<{ sessionId: string }>("session/new", workspace)).sessionId;
    if (options.sessionId) {
      // Unlike session/load, session/resume does not replay the old transcript.
      await transport.request("session/resume", { ...workspace, sessionId });
    }
    await options.onSession?.(sessionId);
    signal?.throwIfAborted();

    if (options.modelId !== undefined) {
      await transport.request("session/set_model", { sessionId, modelId: options.modelId });
    }
    signal?.throwIfAborted();
    activeSession = sessionId;
    const promptResult = await transport.request<Omit<AntigravityTurnResult, "sessionId">>(
      "session/prompt",
      { sessionId, prompt: options.prompt },
    );
    result = { ...promptResult, sessionId };
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(abortTimer);
    await transport.close();
  }
  if (result.usage) options.onUsage?.(result.usage);
  options.onDone?.(result);
  return result;
}
