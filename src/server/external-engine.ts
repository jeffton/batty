import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExternalTurnRequest, ExternalTurnRunner } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { ANTIGRAVITY, ANTIGRAVITY_DISABLED } from "./external-models";
import { antigravityEffort } from "./antigravity-effort";
import { externalPrompt } from "./external-prompt";
import { projectRuntimeNoticeRequest } from "./runtime-notices";
import { prepareProviderImage } from "./provider-images";
import {
  KEEPER_CANCEL_TOOLS,
  KEEPER_DEADLINE,
  KEEPER_RECEIPT,
  keeperToolReplyName,
  type KeeperEvent,
  type KeeperToolReply,
} from "./antigravity-keeper-protocol";
import {
  jobOwner,
  keeperAlive,
  keeperDirectory,
  readKeeperEvents,
  releaseKeeper,
  SPOOL_INTERVAL_MS,
  startKeeper,
  stopKeeper,
  terminalReceipt,
  writeReceipt,
} from "./antigravity-job";

async function applyKeeperEvent(
  turn: ExternalTurnRequest,
  directory: string,
  event: KeeperEvent,
  cancel: AbortSignal,
) {
  if (event.type === "tool") {
    const replyFile = join(directory, keeperToolReplyName(event.id));
    if (event.seq < turn.cursor || (event.seq === turn.cursor && existsSync(replyFile))) return;
    cancel.throwIfAborted();
    const applied = await turn.applyEvent({ ...event, callId: event.id }, cancel);
    if (!applied) throw new Error("Missing Batty tool receipt");
    const reply: KeeperToolReply = applied.terminate
      ? { terminate: true }
      : {
          entry: applied.entry,
          result: {
            content: await Promise.all(
              applied.result.content.map((part) =>
                part.type === "text"
                  ? { type: "text" as const, text: part.text }
                  : prepareProviderImage(part),
              ),
            ),
            isError: applied.result.isError,
          },
        };
    await writeReceipt(replyFile, reply);
    return applied.terminate;
  } else if (event.seq > turn.cursor) {
    if (event.type === "text") await turn.applyEvent(event);
    else {
      const usage = event.usage;
      await turn.applyEvent({
        seq: event.seq,
        type: "usage",
        usage: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          totalTokens: usage.totalTokens,
          cacheRead: usage.cachedReadTokens ?? 0,
          cacheWrite: usage.cachedWriteTokens ?? 0,
          reasoning: usage.thoughtTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
    }
  }
}

const interrupted = () => ({
  interrupted:
    "Antigravity helper was lost. The prompt was not repeated; pending tool outcomes may be unknown.",
});

async function followTurn(turn: ExternalTurnRequest, directory: string) {
  const owner = await jobOwner(directory);
  if (!owner) return interrupted();
  const cancel = new AbortController();
  const checkCancelled = () => {
    if (existsSync(join(directory, KEEPER_CANCEL_TOOLS)))
      cancel.abort(
        new Error(
          readFileSync(join(directory, KEEPER_CANCEL_TOOLS), "utf8") ||
            "Antigravity cancelled its pending Batty tool",
        ),
      );
    else if (!keeperAlive(owner) && !existsSync(join(directory, KEEPER_RECEIPT)))
      cancel.abort(new Error(interrupted().interrupted));
  };
  const monitor = setInterval(checkCancelled, SPOOL_INTERVAL_MS).unref();
  const events = readKeeperEvents(directory);
  let committedToolSeq: number | undefined;
  let boundaryEventSeq = turn.boundaryEventSeq;
  try {
    while (true) {
      turn.signal.throwIfAborted();
      const terminal = await terminalReceipt(directory);
      if (!terminal && !keeperAlive(owner)) {
        if (await terminalReceipt(directory)) continue;
        return interrupted();
      }
      for await (const event of events(turn.cursor)) {
        turn.signal.throwIfAborted();
        if (boundaryEventSeq !== undefined && event.seq > boundaryEventSeq) continue;
        checkCancelled();
        if (
          event.type === "tool" &&
          event.seq > turn.cursor &&
          (cancel.signal.aborted || terminal?.status === "stopped" || terminal?.status === "failed")
        )
          return {
            interrupted:
              cancel.signal.reason?.message ??
              "Antigravity ended before its pending tool could be delivered",
          };
        if (
          existsSync(join(directory, KEEPER_DEADLINE)) &&
          event.seq > turn.cursor &&
          event.seq !== turn.pendingEventSeq
        )
          continue;
        const endsRound = await applyKeeperEvent(turn, directory, event, cancel.signal);
        if (event.type === "tool") {
          committedToolSeq = event.seq;
          if (endsRound) boundaryEventSeq = event.seq;
        }
      }
      if (terminal) {
        switch (terminal.status) {
          case "failed":
            throw new Error(terminal.error);
          case "stopped":
            throw new Error("Antigravity turn stopped");
          case "boundary":
            return terminal.sessionId
              ? {
                  imageBoundarySession: {
                    sessionId: terminal.sessionId,
                    contextKey: owner.contextKey,
                  },
                }
              : undefined;
          case "mcp-deadline":
            if (
              committedToolSeq !== undefined &&
              terminal.toolIds.some((id) => existsSync(join(directory, keeperToolReplyName(id))))
            )
              return { continueAfterTools: committedToolSeq };
            return { interrupted: "Antigravity timed out before its tool reached Batty" };
          case "done":
            return {
              sessionId: terminal.result.sessionId,
              contextKey: owner.contextKey,
              contextUsage: terminal.contextUsage,
              stopReason:
                terminal.result.stopReason === "end_turn" ? ("stop" as const) : ("length" as const),
            };
        }
      }
      await delay(SPOOL_INTERVAL_MS, undefined, { signal: turn.signal });
    }
  } catch (error) {
    if (cancel.signal.aborted) return { interrupted: String(cancel.signal.reason) };
    throw error;
  } finally {
    clearInterval(monitor);
  }
}

export function createExternalEngine(
  root: string,
  validateMemory: (id: number, messages: readonly Message[]) => void,
  enabled: () => boolean,
): ExternalTurnRunner {
  return {
    matches: ({ provider }) => provider === ANTIGRAVITY,
    restartOnImage: true,
    resumeAfterImage: true,
    replayable: true,
    cleanup: (id) => releaseKeeper(keeperDirectory(root, id)),
    async run(turn) {
      const directory = keeperDirectory(root, turn.runId);
      if (!turn.recovering) {
        if (!enabled()) throw new Error(ANTIGRAVITY_DISABLED);
        if (!turn.cwd) throw new Error("Antigravity requires a workspace");
        const messages = projectRuntimeNoticeRequest({ messages: [...turn.messages] }).messages;
        validateMemory(turn.conversationId, messages);
        const modelId = turn.model.modelId;
        const effort = antigravityEffort(turn.thinkingLevel);
        const { prompt, sessionId, contextKey } = await externalPrompt(
          messages,
          turn.previousAnswer,
          modelId,
          turn.cwd,
          effort,
          turn.externalContinuation,
        );
        const tools = turn.tools.map(({ name, description, parameters }) => ({
          name,
          description,
          inputSchema: { ...parameters },
        }));
        await mkdir(root, { mode: 0o700, recursive: true });
        turn.signal.throwIfAborted();
        await startKeeper(
          directory,
          { modelId, effort, sessionId, prompt, tools },
          contextKey,
          turn.taskId,
          enabled,
        );
      }
      const stop = () => {
        void stopKeeper(directory).catch((error: unknown) =>
          console.error("Antigravity Stop failed", error),
        );
      };
      turn.stopSignal.addEventListener("abort", stop, { once: true });
      try {
        if (turn.stopSignal.aborted) await stopKeeper(directory);
        return await followTurn(turn, directory);
      } finally {
        turn.stopSignal.removeEventListener("abort", stop);
      }
    },
  };
}
