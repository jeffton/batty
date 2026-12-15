import { appendFileSync, closeSync, existsSync, openSync, statSync, writeFileSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runAntigravityTurn } from "./antigravity-acp";
import {
  KEEPER_CANCEL_TOOLS,
  KEEPER_EVENTS,
  KEEPER_DEADLINE,
  KEEPER_RECEIPT,
  KEEPER_RELEASE,
  KEEPER_STOP,
  keeperToolReplyName,
  type KeeperEventData,
  type KeeperReceipt,
  type KeeperRequest,
  type KeeperToolReply,
} from "./antigravity-keeper-protocol";
import { externalMcpDeadline, startExternalMcpBridge } from "./external-mcp";
import { MODEL_STREAM_IDLE_TIMEOUT_MS } from "./model-stream-timeout";
import { previewToolOutput, readToolOutput } from "./tool-output-pages";

const spoolIntervalMs = 100;
const boundaryStop = Symbol("Batty turn boundary");
const userStop = Symbol("User requested Stop");

async function waitForReply(path: string, signal: AbortSignal): Promise<KeeperToolReply> {
  while (true) {
    signal.throwIfAborted();
    try {
      return JSON.parse(await readFile(path, { encoding: "utf8", signal }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await delay(spoolIntervalMs, undefined, { signal });
  }
}

async function runTurn(
  directory: string,
  { tools, ...request }: KeeperRequest,
  emit: (event: KeeperEventData) => void,
): Promise<KeeperReceipt> {
  const boundary = new AbortController();
  const { signal } = boundary;
  const stopPath = join(directory, KEEPER_STOP);
  const releasePath = join(directory, KEEPER_RELEASE);
  const permissions = new Set(tools.map(({ name }) => `mcp_batty_${name}`));
  const canPageOutput = tools.some(({ name }) => name === readToolOutput);
  let contextUsage: { used: number; size: number } | undefined;
  let idle: NodeJS.Timeout | undefined;
  const activeCalls = new Set<string>();
  let deadlineTools: string[] = [];
  let toolId = 0;

  function abortTurn(reason?: unknown) {
    if (signal.aborted) return;
    try {
      if (reason === externalMcpDeadline) {
        deadlineTools = [...activeCalls];
        writeFileSync(join(directory, KEEPER_DEADLINE), "", { mode: 0o600 });
      } else if (activeCalls.size) {
        writeFileSync(
          join(directory, KEEPER_CANCEL_TOOLS),
          reason instanceof Error ? reason.message : "",
          { mode: 0o600 },
        );
      }
    } catch (error) {
      boundary.abort(new Error("Could not invalidate pending Batty tools", { cause: error }));
      return;
    }
    boundary.abort(reason);
  }

  function progress() {
    clearTimeout(idle);
    if (!activeCalls.size && !signal.aborted) {
      idle = setTimeout(
        () => abortTurn(new Error("Antigravity stopped responding")),
        MODEL_STREAM_IDLE_TIMEOUT_MS,
      ).unref();
    }
  }

  function checkStop() {
    try {
      if (
        statSync(stopPath, { throwIfNoEntry: false }) ||
        statSync(releasePath, { throwIfNoEntry: false })
      )
        abortTurn(userStop);
    } catch (error) {
      abortTurn(error);
    }
  }

  async function abortTool(reason: unknown) {
    abortTurn(reason);
    await bridge.close();
  }

  // MCP HTTP can outrun the last input echo on ACP stdout. Keep the stream timeout armed while waiting.
  const inputReady = Promise.withResolvers<void>();
  signal.addEventListener("abort", () => inputReady.resolve(), { once: true });
  const bridge = await startExternalMcpBridge(tools, async (name, args, toolSignal, deliver) => {
    const id = String(++toolId);
    const cancelTools = () => {
      checkStop();
      const reason = toolSignal.reason;
      abortTurn(
        reason === externalMcpDeadline
          ? reason
          : new Error(
              typeof reason === "string"
                ? `Antigravity cancelled a pending Batty tool: ${reason}`
                : "Antigravity cancelled a pending Batty tool; its outcome may be unknown",
            ),
      );
    };
    toolSignal.addEventListener("abort", cancelTools, { once: true });
    try {
      await inputReady.promise;
      checkStop();
      signal.throwIfAborted();
      toolSignal.throwIfAborted();
      activeCalls.add(id);
      clearTimeout(idle);
      emit({ type: "tool", id, name, args });
      const reply = await waitForReply(
        join(directory, keeperToolReplyName(id)),
        AbortSignal.any([signal, toolSignal]),
      );
      checkStop();
      signal.throwIfAborted();
      toolSignal.throwIfAborted();
      if ("terminate" in reply) return abortTurn(boundaryStop);
      if ("error" in reply) return abortTool(new Error(reply.error));
      await deliver(
        canPageOutput && name !== readToolOutput
          ? { ...reply.result, content: previewToolOutput(reply.result.content, reply.entry) }
          : reply.result,
      );
    } catch (error) {
      return abortTool(error);
    } finally {
      toolSignal.removeEventListener("abort", cancelTools);
      activeCalls.delete(id);
      progress();
    }
  });

  const stopMonitor = setInterval(checkStop, spoolIntervalMs).unref();
  try {
    checkStop();
    progress();
    const result = await runAntigravityTurn({
      ...request,
      workspaceRoot: directory,
      mcpServers: [bridge.mcpServer],
      signal,
      allowTool: ({ name }) => name !== undefined && permissions.has(name),
      onSession: progress,
      onInputReady: inputReady.resolve,
      onInputError: abortTurn,
      onTool: progress,
      onText: (delta, kind) => {
        progress();
        if (!signal.aborted) emit({ type: "text", delta, kind });
      },
      onContextUsage: (usage) => {
        progress();
        contextUsage = usage;
      },
      onUsage: (usage) => {
        if (!signal.aborted) emit({ type: "usage", usage });
      },
    });
    if (signal.reason === boundaryStop && result.stopReason === "cancelled")
      return { status: "boundary", sessionId: result.sessionId };
    signal.throwIfAborted();
    if (activeCalls.size) throw new Error("Antigravity ended with pending Batty tools");
    if (result.stopReason === "cancelled") throw new Error("Antigravity turn cancelled");
    if (result.stopReason === "refusal") throw new Error("Antigravity declined the request");
    return { status: "done", result, contextUsage };
  } catch (error) {
    abortTurn(error);
    if (signal.reason === userStop) return { status: "stopped" };
    if (signal.reason === externalMcpDeadline)
      return { status: "mcp-deadline", toolIds: deadlineTools };
    if (signal.reason === boundaryStop) return { status: "boundary" };
    throw signal.reason ?? error;
  } finally {
    clearInterval(stopMonitor);
    clearTimeout(idle);
    abortTurn();
    await bridge.close();
  }
}

async function main(directory: string) {
  const events = openSync(join(directory, KEEPER_EVENTS), "wx", 0o600);
  let seq = 0;
  let receipt: KeeperReceipt;
  try {
    process.stdin.setEncoding("utf8");
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const request = JSON.parse(input) as KeeperRequest;
    receipt = await runTurn(directory, request, (event) => {
      appendFileSync(events, JSON.stringify({ seq: ++seq, ...event }) + "\n");
    });
  } catch (error) {
    receipt = { status: "failed", error: error instanceof Error ? error.message : String(error) };
  } finally {
    closeSync(events);
  }
  const path = join(directory, KEEPER_RECEIPT);
  await writeFile(path + ".tmp", JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
  await rename(path + ".tmp", path);
  if (existsSync(join(directory, KEEPER_RELEASE)))
    await rm(directory, { recursive: true, force: true });
}

await main(process.argv[2]!);
