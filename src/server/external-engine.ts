import type { ExternalTurnRequest } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { neonModel, ANTIGRAVITY } from "./external-models";
import { externalPrompt } from "./external-prompt";
import { runAntigravityTurn } from "./antigravity-acp";
import { startExternalMcpBridge } from "./external-mcp";
import { projectRuntimeNoticeRequest } from "./runtime-notices";
import { prepareProviderImage } from "./provider-images";
import { MODEL_STREAM_IDLE_TIMEOUT_MS } from "./model-stream-timeout";

export function createExternalEngine(
  validateMemory: (id: number, messages: readonly Message[]) => void,
) {
  return {
    matches: ({ provider }: { provider: string }) => provider === ANTIGRAVITY,
    restartOnImage: true,
    async run(turn: ExternalTurnRequest) {
      const model = neonModel(turn.model)!;
      if (!turn.cwd) throw new Error("Antigravity requires a workspace");
      const messages = projectRuntimeNoticeRequest({ messages: [...turn.messages] }).messages;
      validateMemory(turn.conversationId, messages);
      const { prompt, sessionId, contextKey } = await externalPrompt(
        messages,
        turn.previousAnswer,
        model.id,
        turn.cwd,
      );
      const tools = turn.tools.map(({ name, description, parameters }) => ({
        name,
        description,
        inputSchema: { ...parameters },
      }));
      const permissions = new Set(tools.map(({ name }) => `mcp_batty_${name}`));
      const boundary = new AbortController();
      let idle: NodeJS.Timeout | undefined;
      let activeCalls = 0;
      function progress() {
        clearTimeout(idle);
        if (!activeCalls && !boundary.signal.aborted) {
          idle = setTimeout(
            () => boundary.abort(new Error("Antigravity stopped responding")),
            MODEL_STREAM_IDLE_TIMEOUT_MS,
          ).unref();
        }
      }
      const bridge = await startExternalMcpBridge(tools, async (name, args, signal) => {
        activeCalls++;
        clearTimeout(idle);
        try {
          const { result, terminate } = await turn.callTool(name, args, signal);
          if (terminate) {
            boundary.abort();
            return { content: [] };
          }
          const content = await Promise.all(
            result.content.map((part) =>
              part.type === "text"
                ? { type: "text" as const, text: part.text }
                : prepareProviderImage(part),
            ),
          );
          return { content, isError: result.isError };
        } finally {
          activeCalls--;
          progress();
        }
      });
      try {
        progress();
        let contextUsage: { used: number; size: number } | undefined;
        const result = await runAntigravityTurn({
          modelId: model.id,
          sessionId,
          prompt,
          mcpServers: [bridge.mcpServer],
          signal: AbortSignal.any([turn.signal, boundary.signal]),
          allowTool: ({ name }) => name !== undefined && permissions.has(name),
          onSession: progress,
          onTool: progress,
          onText: (delta, kind) => {
            progress();
            turn.emitText(delta, kind);
          },
          onContextUsage: (usage) => {
            progress();
            contextUsage = usage;
          },
          onUsage: (usage) =>
            turn.setUsage({
              input: usage.inputTokens,
              output: usage.outputTokens,
              totalTokens: usage.totalTokens,
              cacheRead: usage.cachedReadTokens ?? 0,
              cacheWrite: usage.cachedWriteTokens ?? 0,
              reasoning: usage.thoughtTokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            }),
        });
        boundary.signal.throwIfAborted();
        if (result.stopReason === "cancelled") throw new Error("Antigravity turn cancelled");
        if (result.stopReason === "refusal") throw new Error("Antigravity declined the request");
        return {
          sessionId: result.sessionId,
          contextKey,
          contextUsage,
          stopReason: result.stopReason === "end_turn" ? ("stop" as const) : ("length" as const),
        };
      } catch (error) {
        boundary.signal.throwIfAborted();
        throw error;
      } finally {
        boundary.abort();
        clearTimeout(idle);
        await bridge.close();
      }
    },
  };
}
