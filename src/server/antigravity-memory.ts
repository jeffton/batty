import type { Message, Usage } from "@earendil-works/pi-ai";
import {
  runAntigravityTurn,
  type AntigravityPromptBlock,
  type AntigravityUsage,
} from "./antigravity-acp";
import { ANTIGRAVITY_DISABLED } from "./external-models";
import type { MemoryCall } from "./memory-usage";

export const ANTIGRAVITY_MEMORY_IDLE_TIMEOUT_MS = 300_000;

export type AntigravityMemoryOptions = {
  enabled: () => boolean;
  executable?: string;
  idleTimeoutMs?: number;
  runTurn?: typeof runAntigravityTurn;
};

export type AntigravityMemoryOutcome = {
  text: string;
  stopReason: MemoryCall["stopReason"];
  responseId?: string;
  usage?: Usage;
  failureMessage?: string;
  aborted: boolean;
  retryable: boolean;
  thrown?: unknown;
};

const NON_RETRYABLE_PATTERNS = [
  ANTIGRAVITY_DISABLED,
  "Antigravity does not offer model ",
  "does not offer effort ",
  "Select an Antigravity base model to set effort",
];

function isRetryableAntigravityError(message: string) {
  return !NON_RETRYABLE_PATTERNS.some((pattern) => message.includes(pattern));
}

export function antigravityUsageToPi(usage: AntigravityUsage): Usage {
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cacheRead: usage.cachedReadTokens ?? 0,
    cacheWrite: usage.cachedWriteTokens ?? 0,
    reasoning: usage.thoughtTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function messagesToPrompt(messages: readonly Message[]): AntigravityPromptBlock[] {
  const text = messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .filter(Boolean)
    .join("\n\n");
  return [{ type: "text", text }];
}

export async function completeAntigravityMemory({
  modelId,
  effort,
  optionalEffort = false,
  messages,
  signal,
  options,
}: {
  modelId: string;
  effort: string | undefined;
  optionalEffort?: boolean;
  messages: readonly Message[];
  signal: AbortSignal | undefined;
  options: AntigravityMemoryOptions;
}): Promise<AntigravityMemoryOutcome> {
  signal?.throwIfAborted();
  if (!options.enabled()) {
    return {
      text: "",
      stopReason: "error",
      failureMessage: ANTIGRAVITY_DISABLED,
      aborted: false,
      retryable: false,
    };
  }
  const idleTimeoutMs = options.idleTimeoutMs ?? ANTIGRAVITY_MEMORY_IDLE_TIMEOUT_MS;
  const idleAbort = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    if (!signal?.aborted && !idleAbort.signal.aborted) {
      idleTimer = setTimeout(
        () => idleAbort.abort(new Error("Antigravity stopped responding")),
        idleTimeoutMs,
      ).unref();
    }
  };
  const turnSignal = signal ? AbortSignal.any([signal, idleAbort.signal]) : idleAbort.signal;
  let text = "";
  let usage: Usage | undefined;
  const run = options.runTurn ?? runAntigravityTurn;
  try {
    resetIdle();
    const result = await run({
      prompt: messagesToPrompt(messages),
      executable: options.executable,
      modelId,
      effort,
      optionalEffort,
      beforeSpawn: () => {
        if (!options.enabled()) throw new Error(ANTIGRAVITY_DISABLED);
      },
      mcpServers: [],
      signal: turnSignal,
      onSession: resetIdle,
      onInputReady: resetIdle,
      onText: (delta, kind) => {
        resetIdle();
        if (kind === "message") text += delta;
      },
      onContextUsage: resetIdle,
      onUsage: (reported) => {
        usage = antigravityUsageToPi(reported);
      },
    });
    if (!usage && result.usage) usage = antigravityUsageToPi(result.usage);
    if (signal?.aborted) {
      return {
        text: "",
        stopReason: "aborted",
        responseId: result.sessionId,
        usage,
        failureMessage: "Antigravity turn aborted",
        aborted: true,
        retryable: false,
      };
    }
    if (idleAbort.signal.aborted) {
      return {
        text: "",
        stopReason: "error",
        responseId: result.sessionId,
        usage,
        failureMessage: "Antigravity stopped responding",
        aborted: false,
        retryable: true,
      };
    }
    switch (result.stopReason) {
      case "end_turn": {
        const trimmed = text.trim();
        return {
          text: trimmed,
          stopReason: "stop",
          responseId: result.sessionId,
          usage,
          failureMessage: trimmed ? undefined : "Empty memory summary",
          aborted: false,
          retryable: !trimmed,
        };
      }
      case "refusal":
        return {
          text: "",
          stopReason: "error",
          responseId: result.sessionId,
          usage,
          failureMessage: "Antigravity declined the request",
          aborted: false,
          retryable: false,
        };
      case "max_tokens":
      case "max_turn_requests":
        return {
          text: "",
          stopReason: "length",
          responseId: result.sessionId,
          usage,
          failureMessage: "Memory model stopped: length",
          aborted: false,
          retryable: false,
        };
      case "cancelled":
        return {
          text: "",
          stopReason: "error",
          responseId: result.sessionId,
          usage,
          failureMessage: "Antigravity turn cancelled",
          aborted: false,
          retryable: true,
        };
    }
  } catch (error) {
    if (signal?.aborted) {
      return {
        text: "",
        stopReason: "aborted",
        usage,
        failureMessage: error instanceof Error ? error.message : String(error),
        aborted: true,
        retryable: false,
        thrown: error,
      };
    }
    if (idleAbort.signal.aborted) {
      return {
        text: "",
        stopReason: "error",
        usage,
        failureMessage: "Antigravity stopped responding",
        aborted: false,
        retryable: true,
      };
    }
    const failureMessage = error instanceof Error ? error.message : String(error);
    if (failureMessage === ANTIGRAVITY_DISABLED) {
      return {
        text: "",
        stopReason: "error",
        usage,
        failureMessage,
        aborted: false,
        retryable: false,
      };
    }
    return {
      text: "",
      stopReason: "thrown",
      usage,
      failureMessage,
      aborted: false,
      retryable: isRetryableAntigravityError(failureMessage),
      thrown: error,
    };
  } finally {
    clearTimeout(idleTimer);
  }
}
